// Post-finish cleanup for Quick Match (PublicRaceRoom).
//
// Quick Match rooms are single-shot and never wind down on idleness
// (`expiresWhenIdle() === false`). Previously, every cleanup gate in onAlarm()
// required `players.length === 0`, so a finished Quick Match whose players
// left their tabs open on the results screen lingered in DO storage forever.
//
// POST_FINISH_CLEANUP_MS bounds a finished Quick Match regardless of
// occupancy:
//   - Before the deadline, players viewing results remain connected normally
//     and can reload/reconnect without extending the deadline.
//   - At/after the deadline, still-attached sockets receive `room-expired`
//     (so PartySocket's expiry latch closes client-side instead of looping)
//     and are closed, the router pointer is released if still pinned, and DO
//     storage is deleted — while still protecting any open captcha challenge
//     or unsettled D1 result outbox.
//   - Private rooms (`RaceRoom`) are untouched so hosts can reconfigure and
//     rematch until their own 30-minute idle winddown.

import { describe, it, expect, beforeEach } from "vitest";
import { env, SELF, runInDurableObject } from "cloudflare:test";

import {
  POST_FINISH_CLEANUP_MS,
} from "./public-room.js";
import {
  PRIVATE_ROOM_IDLE_MS,
  RESULT_OUTBOX_TTL_MS,
  ROOM_MAX_AGE_MS,
} from "./room.js";
import {
  ADMISSION_PASS_TTL_MS,
  issueAdmissionPass,
} from "./admission-pass.js";
import {
  EXPIRED_ROOM_STATE,
  ROOM_EXPIRED_TYPE,
  INVITE_EXPIRED_REASON,
} from "../public/src/room-expiry.js";

const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));

function makeConn(label) {
  return {
    label,
    id: "sock-" + crypto.randomUUID(),
    sent: [],
    closed: null,
    state: { hasAdmissionPass: true },
    send(s) { this.sent.push(JSON.parse(s)); },
    setState(s) { this.state = s; },
    close(code, reason) { this.closed = { code, reason }; },
    lastOf(type) { return [...this.sent].reverse().find((m) => m.type === type) ?? null; },
  };
}

/** getConnections() is an iterator under `hibernate: true`, never an array. */
function connectionIterator(conns) {
  let i = 0;
  const it = {
    [Symbol.iterator]() { return it; },
    next() {
      return i < conns.length ? { done: false, value: conns[i++] } : { done: true, value: undefined };
    },
  };
  return it;
}

async function withRoom(binding, name, conns, fn, { stubRelease = true } = {}) {
  const stub = binding.get(binding.idFromName(name));
  return runInDurableObject(stub, async (room) => {
    if (!room.state) await room.onStart();
    room.getConnections = () => connectionIterator(conns);
    room.broadcast = (s) => { for (const c of conns) c.send(s); };
    if (stubRelease && room.releaseLobby) room.releaseLobby = async () => {};

    const writes = [];
    const originalPersist = room.persistResults?.bind(room);
    if (originalPersist) {
      room.persistResults = () => {
        const p = originalPersist();
        writes.push(p);
        return p;
      };
    }
    return fn(room, { settled: () => Promise.allSettled(writes) });
  });
}

const withPublicRoom = (conns, fn, opts) =>
  withRoom(env.PublicRaceRoom, "m-pfc-" + crypto.randomUUID(), conns, fn, opts);
const withPrivateRoom = (conns, fn) =>
  withRoom(env.RaceRoom, "pfc-" + crypto.randomUUID(), conns, fn);

async function join(room, conn, handle, extra = {}) {
  const playerId = crypto.randomUUID();
  await room.handleHello(conn, {
    type: "hello", playerId, handle, deviceId: "dev-" + handle, ...extra,
  });
  return playerId;
}

async function runCountdown(room) {
  for (let i = 0; i < 8 && room.state.state === "countdown"; i++) {
    room.state.countdownAt = Date.now() - 1;
    await room.onAlarm();
  }
  expect(room.state.state).toBe("racing");
}

async function answerCorrectly(room, conn) {
  const player = room.playerFor(conn);
  const problem = room.state.problemSequence[player.score];
  await room.handleAnswer(conn, { type: "answer", value: String(problem.answer) });
}

/** Finish `conns` at a human pace so no captcha challenge holds their rows. */
async function raceToFinish(room, conns, elapsedMs = 8000) {
  room.state.raceStartedAt = Date.now() - elapsedMs;
  for (let i = 0; i < room.state.raceLength; i++) {
    for (const conn of conns) await answerCorrectly(room, conn);
  }
}

async function startAndFinishPublicRace(room, conns, settled) {
  room.state.autoStartDeadline = Date.now() - 1;
  await room.onAlarm();
  await runCountdown(room);
  await raceToFinish(room, conns);
  await settled();
  expect(room.state.state).toBe("finished");
}

function breakD1(room) {
  const realEnv = room.env;
  const fail = async () => { throw new Error("D1 unavailable (test)"); };
  const broken = {
    prepare() {
      return { bind: () => ({ run: fail, all: fail, first: fail, raw: fail }) };
    },
  };
  room.env = new Proxy(realEnv, { get: (target, key) => (key === "DB" ? broken : target[key]) });
  return () => { room.env = realEnv; };
}

async function rowsForRoom(roomId) {
  const res = await env.DB.prepare(
    "SELECT * FROM race_results WHERE room_id = ? ORDER BY device_id",
  ).bind(roomId).all();
  return res.results;
}

beforeEach(async () => {
  await env.DB.exec("DELETE FROM race_results");
});

describe("PublicRaceRoom — post-finish cleanup", () => {
  it("keeps results viewers connected before the deadline and reclaims idle sockets + storage once due", async () => {
    const a = makeConn("a");
    const b = makeConn("b");
    const conns = [a, b];
    await withPublicRoom(conns, async (room, { settled }) => {
      const aId = await join(room, a, "Alice", { difficulty: "medium" });
      await join(room, b, "Bob", { difficulty: "medium" });

      const beforeFinish = Date.now();
      await startAndFinishPublicRace(room, [a, b], settled);

      // Both players stay attached on the results screen (players.length === 2).
      expect(room.state.players).toHaveLength(2);
      expect(room.state.idleCleanupAt).toBeNull();
      const deadline = room.state.postFinishCleanupAt;
      expect(deadline).toBeGreaterThanOrEqual(beforeFinish + POST_FINISH_CLEANUP_MS);
      expect(await room.ctx.storage.getAlarm()).toBe(deadline);
      // Server-only bookkeeping must never reach the wire.
      expect(room.publicState().postFinishCleanupAt).toBeUndefined();

      // Before the deadline: alarm wake-ups leave players viewing results alone.
      await room.onAlarm();
      expect(room.state.state).toBe("finished");
      expect(room.state.players).toHaveLength(2);
      expect(a.closed).toBeNull();
      expect(b.closed).toBeNull();
      expect(a.sent.some((m) => m.type === ROOM_EXPIRED_TYPE)).toBe(false);
      expect(b.sent.some((m) => m.type === ROOM_EXPIRED_TYPE)).toBe(false);
      expect(await room.ctx.storage.get("state")).toBeTruthy();

      // Reconnecting while viewing results still works and does NOT extend
      // the post-finish cleanup deadline.
      const aReload = makeConn("a-reload");
      conns.push(aReload);
      await room.handleHello(aReload, {
        type: "hello", playerId: aId, handle: "Alice", deviceId: "dev-Alice", difficulty: "medium",
      });
      expect(aReload.lastOf("hello-ack")).toBeTruthy();
      expect(room.state.postFinishCleanupAt).toBe(deadline);

      // Once the deadline passes, even with sockets still attached and nobody
      // disconnecting, the room notifies, evicts, and reclaims storage.
      room.state.postFinishCleanupAt = Date.now() - 1;
      await room.onAlarm();

      for (const c of [a, b, aReload]) {
        const expired = c.sent.filter((m) => m.type === ROOM_EXPIRED_TYPE);
        expect(expired).toHaveLength(1);
        expect(expired[0].roomId).toBe(room.name);
        expect(c.closed).not.toBeNull();
      }
      expect(await room.ctx.storage.get("state")).toBeUndefined();
      expect(await room.ctx.storage.getAlarm()).toBeNull();
      expect(room.state.players).toEqual([]);
      expect(room.state.nextPid).toBe(1);

      // A follow-up onClose from an evicted socket must not re-persist state
      // or re-arm an alarm.
      await room.onClose(aReload);
      await room.onClose(b);
      expect(await room.ctx.storage.get("state")).toBeUndefined();
      expect(await room.ctx.storage.getAlarm()).toBeNull();
    });
  });

  it("releases a still-pinned LobbyRouter pointer when post-finish cleanup tears down", async () => {
    const routerStub = env.LobbyRouter.get(env.LobbyRouter.idFromName("medium"));
    const { roomId } = await routerStub.pick("medium");

    const a = makeConn("a");
    await withRoom(env.PublicRaceRoom, roomId, [a], async (room, { settled }) => {
      await join(room, a, "Alice", { difficulty: "medium" });
      // Transition directly to finished without runAutoStart's release so
      // LobbyRouter still points at this room (as if start-of-race release
      // had exhausted its retries).
      room.state.state = "racing";
      room.state.raceStartedAt = Date.now() - 8000;
      room.state.players[0].score = room.state.raceLength;
      room.state.players[0].finishMs = 8000;
      room.finishRace(8000);
      await settled();
      await room.persist();

      room.state.postFinishCleanupAt = Date.now() - 1;
      await room.onAlarm();

      expect(a.closed).not.toBeNull();
      expect(await room.ctx.storage.get("state")).toBeUndefined();
      expect(await room.ctx.storage.getAlarm()).toBeNull();
    }, { stubRelease: false });

    // Router must now hand out a fresh room rather than the reclaimed one.
    expect((await routerStub.pick("medium")).roomId).not.toBe(roomId);
  });

  it("still evicts sockets and reclaims storage even if LobbyRouter.release throws", async () => {
    const a = makeConn("a");
    await withPublicRoom([a], async (room, { settled }) => {
      await join(room, a, "Alice", { difficulty: "medium" });
      await startAndFinishPublicRace(room, [a], settled);

      const realEnv = room.env;
      const brokenRouter = {
        idFromName: (n) => realEnv.LobbyRouter.idFromName(n),
        get: () => ({ release: async () => { throw new Error("router down (test)"); } }),
      };
      room.releaseLobby = Object.getPrototypeOf(room).releaseLobby.bind(room);
      room.env = new Proxy(realEnv, { get: (target, key) => (key === "LobbyRouter" ? brokenRouter : target[key]) });
      try {
        room.state.postFinishCleanupAt = Date.now() - 1;
        await room.onAlarm();
      } finally {
        room.env = realEnv;
      }

      expect(a.closed).not.toBeNull();
      expect(a.lastOf(ROOM_EXPIRED_TYPE)).toBeTruthy();
      expect(await room.ctx.storage.get("state")).toBeUndefined();
      expect(await room.ctx.storage.getAlarm()).toBeNull();
    });
  });

  it("evicts idle sockets while preserving owed D1 outbox rows during an outage", async () => {
    const a = makeConn("a");
    const b = makeConn("b");
    await withPublicRoom([a, b], async (room, { settled }) => {
      await join(room, a, "Alice", { difficulty: "medium" });
      await join(room, b, "Bob", { difficulty: "medium" });

      const restore = breakD1(room);
      await startAndFinishPublicRace(room, [a, b], settled);
      expect(await rowsForRoom(room.state.id)).toHaveLength(0);
      expect(room.state.pendingResults).toHaveLength(2);

      // Post-finish cleanup fires while D1 is still down and both players stay
      // attached.
      room.state.postFinishCleanupAt = Date.now() - 1;
      await room.onAlarm();

      // Sockets were evicted, but storage kept a stub for the owed rows.
      expect(a.closed).not.toBeNull();
      expect(b.closed).not.toBeNull();
      expect(a.lastOf(ROOM_EXPIRED_TYPE)).toBeTruthy();
      expect(room.state.players).toEqual([]);
      const stored = await room.ctx.storage.get("state");
      expect(stored).toBeTruthy();
      expect(stored.state).toBe(EXPIRED_ROOM_STATE);
      expect(stored.expiredAt).toBeGreaterThan(0);
      expect(stored.pendingResults).toHaveLength(2);
      expect(stored.idleCleanupAt).toBeGreaterThan(Date.now());
      expect(stored.idleCleanupAt).toBeLessThanOrEqual(Date.now() + RESULT_OUTBOX_TTL_MS + 1000);

      // Cold wake on the outbox stub preserves the tombstone and owed rows.
      await room.onStart();
      expect(room.state.state).toBe(EXPIRED_ROOM_STATE);
      expect(room.state.pendingResults).toHaveLength(2);

      // Once D1 recovers, the owed rows land and cleanup then deletes storage.
      restore();
      for (const e of room.state.pendingResults) e.nextAttemptAt = Date.now() - 1;
      await room.onAlarm();
      expect(room.state.pendingResults).toHaveLength(0);
      expect(await rowsForRoom(room.name)).toHaveLength(2);

      room.state.idleCleanupAt = Date.now() - 1;
      await room.onAlarm();
      expect(await room.ctx.storage.get("state")).toBeUndefined();
      expect(await room.ctx.storage.getAlarm()).toBeNull();
    });
  });

  it("refuses stale-pass reconnects while a post-finish outbox stub waits for D1 or idle cleanup", async () => {
    const name = "m-pfc-outbox-stale-" + crypto.randomUUID();
    const a = makeConn("a");
    await withRoom(env.PublicRaceRoom, name, [a], async (room, { settled }) => {
      await join(room, a, "Alice", { difficulty: "medium" });
      const restore = breakD1(room);
      await startAndFinishPublicRace(room, [a], settled);
      expect(room.state.pendingResults).toHaveLength(1);

      room.state.postFinishCleanupAt = Date.now() - 1;
      await room.onAlarm();
      expect(room.state.state).toBe(EXPIRED_ROOM_STATE);
      expect(room.state.expiredAt).toBeGreaterThan(0);
      restore();
    });

    const stalePass = await issueAdmissionPass(env, name, "public", {
      now: Date.now() - POST_FINISH_CLEANUP_MS - 1000,
    });
    const attemptWs = async (admission) => {
      const qs = admission ? `?admission=${encodeURIComponent(admission)}` : "";
      const res = await SELF.fetch(
        `https://cleanup.test/parties/public-race-room/${name}${qs}`,
        { headers: { Upgrade: "websocket" } },
      );
      expect(res.status).toBe(101);
      const ws = res.webSocket;
      const msgs = [];
      let closed = false;
      ws.addEventListener("message", (e) => { msgs.push(JSON.parse(e.data)); });
      ws.addEventListener("close", () => { closed = true; });
      ws.accept();
      for (let i = 0; i < 100 && !closed; i++) await tick(10);
      return { msgs, closed };
    };

    const whileOwed = await attemptWs(stalePass);
    expect(whileOwed.closed).toBe(true);
    expect(whileOwed.msgs).toEqual([{ type: ROOM_EXPIRED_TYPE, reason: INVITE_EXPIRED_REASON, roomId: name }]);

    const stub = env.PublicRaceRoom.get(env.PublicRaceRoom.idFromName(name));
    await runInDurableObject(stub, async (room) => {
      expect(room.state.state).toBe(EXPIRED_ROOM_STATE);
      expect(room.state.players).toEqual([]);
      expect(room.state.pendingResults).toHaveLength(1);
      expect(room.state.idleCleanupAt).toBeGreaterThan(Date.now());

      // Drain the outbox while idleCleanupAt is still in the future.
      room.state.pendingResults[0].nextAttemptAt = Date.now() - 1;
      await room.onAlarm();
      expect(room.state.pendingResults).toHaveLength(0);
      expect(await rowsForRoom(name)).toHaveLength(1);
    });

    // Even after pendingResults drains, the stub remains expired until deleted.
    const afterDrain = await attemptWs(stalePass);
    expect(afterDrain.closed).toBe(true);
    expect(afterDrain.msgs).toEqual([{ type: ROOM_EXPIRED_TYPE, reason: INVITE_EXPIRED_REASON, roomId: name }]);

    const noPass = await attemptWs(null);
    expect(noPass.closed).toBe(true);
    expect(noPass.msgs).toEqual([{ type: ROOM_EXPIRED_TYPE, reason: INVITE_EXPIRED_REASON, roomId: name }]);
  });

  it("marks empty-room idle-cleanup outbox stubs expired so neither stale nor fresh passes resurrect the room", async () => {
    const name = "m-pfc-idle-outbox-" + crypto.randomUUID();
    const a = makeConn("a");
    await withRoom(env.PublicRaceRoom, name, [a], async (room, { settled }) => {
      await join(room, a, "Alice", { difficulty: "medium" });
      const restore = breakD1(room);
      await startAndFinishPublicRace(room, [a], settled);
      await room.removePlayer(room.playerFor(a).id);
      expect(room.state.players).toEqual([]);

      room.state.idleCleanupAt = Date.now() - 1;
      await room.onAlarm();
      const stored = await room.ctx.storage.get("state");
      expect(stored.state).toBe(EXPIRED_ROOM_STATE);
      expect(stored.expiredAt).toBeGreaterThan(0);
      expect(stored.pendingResults).toHaveLength(1);
      restore();
    });

    const stalePass = await issueAdmissionPass(env, name, "public", {
      now: Date.now() - POST_FINISH_CLEANUP_MS - 1000,
    });
    const freshPass = await issueAdmissionPass(env, name, "public");
    for (const [pass, expectedReason] of [[stalePass, INVITE_EXPIRED_REASON], [freshPass, "idle"]]) {
      const res = await SELF.fetch(
        `https://cleanup.test/parties/public-race-room/${name}?admission=${encodeURIComponent(pass)}`,
        { headers: { Upgrade: "websocket" } },
      );
      expect(res.status).toBe(101);
      const ws = res.webSocket;
      const msgs = [];
      let closed = false;
      ws.addEventListener("message", (e) => { msgs.push(JSON.parse(e.data)); });
      ws.addEventListener("close", () => { closed = true; });
      ws.accept();
      for (let i = 0; i < 100 && !closed; i++) await tick(10);
      expect(closed).toBe(true);
      expect(msgs).toEqual([{ type: ROOM_EXPIRED_TYPE, reason: expectedReason, roomId: name }]);
    }

    const stub = env.PublicRaceRoom.get(env.PublicRaceRoom.idFromName(name));
    const storedAfter = await runInDurableObject(stub, (_room, ctx) => ctx.storage.get("state"));
    expect(storedAfter.state).toBe(EXPIRED_ROOM_STATE);
    expect(storedAfter.players).toEqual([]);
    expect(storedAfter.pendingResults).toHaveLength(1);
  });

  it("releases a wedged LobbyRouter pointer when a matchmade player hits an expired public outbox stub", async () => {
    const routerStub = env.LobbyRouter.get(env.LobbyRouter.idFromName("medium"));
    const { roomId } = await routerStub.pick("medium");

    const a = makeConn("a");
    await withRoom(env.PublicRaceRoom, roomId, [a], async (room, { settled }) => {
      await join(room, a, "Alice", { difficulty: "medium" });
      const restoreD1 = breakD1(room);
      const realEnv = room.env;
      const brokenRouter = {
        idFromName: (n) => realEnv.LobbyRouter.idFromName(n),
        get: () => ({ release: async () => { throw new Error("router down (test)"); } }),
      };
      room.env = new Proxy(realEnv, { get: (target, key) => (key === "LobbyRouter" ? brokenRouter : target[key]) });
      try {
        await startAndFinishPublicRace(room, [a], settled);
        expect(room.state.pendingResults).toHaveLength(1);

        room.state.postFinishCleanupAt = Date.now() - 1;
        await room.onAlarm();
        expect(room.state.state).toBe(EXPIRED_ROOM_STATE);
        expect(room.state.pendingResults).toHaveLength(1);
      } finally {
        room.env = realEnv;
        restoreD1();
      }
    }, { stubRelease: false });

    // Router is still pinned to the expired outbox stub before the next joiner arrives.
    expect((await routerStub.pick("medium")).roomId).toBe(roomId);

    const freshPass = await issueAdmissionPass(env, roomId, "public");
    const res = await SELF.fetch(
      `https://cleanup.test/parties/public-race-room/${roomId}?admission=${encodeURIComponent(freshPass)}`,
      { headers: { Upgrade: "websocket" } },
    );
    expect(res.status).toBe(101);
    const ws = res.webSocket;
    const msgs = [];
    let closed = false;
    ws.addEventListener("message", (e) => { msgs.push(JSON.parse(e.data)); });
    ws.addEventListener("close", () => { closed = true; });
    ws.accept();
    for (let i = 0; i < 100 && !closed; i++) await tick(10);
    expect(closed).toBe(true);
    expect(msgs).toEqual([{ type: ROOM_EXPIRED_TYPE, reason: "idle", roomId }]);

    expect((await routerStub.pick("medium")).roomId).not.toBe(roomId);

    const stub = env.PublicRaceRoom.get(env.PublicRaceRoom.idFromName(roomId));
    const storedAfter = await runInDurableObject(stub, (_room, ctx) => ctx.storage.get("state"));
    expect(storedAfter.state).toBe(EXPIRED_ROOM_STATE);
    expect(storedAfter.pendingResults).toHaveLength(1);
  });

  it("retries a failed LobbyRouter release from an expired public outbox stub on alarm", async () => {
    const routerStub = env.LobbyRouter.get(env.LobbyRouter.idFromName("medium"));
    const { roomId } = await routerStub.pick("medium");

    const a = makeConn("a");
    await withRoom(env.PublicRaceRoom, roomId, [a], async (room, { settled }) => {
      await join(room, a, "Alice", { difficulty: "medium" });
      const restoreD1 = breakD1(room);
      const realEnv = room.env;
      const brokenRouter = {
        idFromName: (n) => realEnv.LobbyRouter.idFromName(n),
        get: () => ({ release: async () => { throw new Error("router down (test)"); } }),
      };
      room.env = new Proxy(realEnv, { get: (target, key) => (key === "LobbyRouter" ? brokenRouter : target[key]) });
      try {
        await startAndFinishPublicRace(room, [a], settled);
        room.state.postFinishCleanupAt = Date.now() - 1;
        await room.onAlarm();
        expect(room.state.state).toBe(EXPIRED_ROOM_STATE);
        expect(room.state.pendingLobbyRelease?.attempts).toBe(2);
        expect(await room.ctx.storage.getAlarm()).toBe(room.state.pendingLobbyRelease.nextAttemptAt);

        const joiner = makeConn("joiner");
        await room.onConnect(joiner, {});
        expect(joiner.closed).not.toBeNull();
        expect(joiner.lastOf(ROOM_EXPIRED_TYPE)).toBeTruthy();
        expect(room.state.pendingLobbyRelease?.attempts).toBe(3);
        expect(room.state.state).toBe(EXPIRED_ROOM_STATE);
        expect(room.state.pendingResults).toHaveLength(1);
      } finally {
        room.env = realEnv;
        restoreD1();
      }

      room.state.pendingLobbyRelease.nextAttemptAt = Date.now() - 1;
      await room.onAlarm();
      expect(room.state.pendingLobbyRelease).toBeNull();
    }, { stubRelease: false });

    expect((await routerStub.pick("medium")).roomId).not.toBe(roomId);
  });

  it("preserves pendingLobbyRelease across empty-room idle-cleanup outbox stubs so alarm retries self-heal", async () => {
    const routerStub = env.LobbyRouter.get(env.LobbyRouter.idFromName("medium"));
    const { roomId } = await routerStub.pick("medium");

    const a = makeConn("a");
    await withRoom(env.PublicRaceRoom, roomId, [a], async (room, { settled }) => {
      await join(room, a, "Alice", { difficulty: "medium" });
      const restoreD1 = breakD1(room);
      const realEnv = room.env;
      const brokenRouter = {
        idFromName: (n) => realEnv.LobbyRouter.idFromName(n),
        get: () => ({ release: async () => { throw new Error("router down (test)"); } }),
      };
      room.env = new Proxy(realEnv, { get: (target, key) => (key === "LobbyRouter" ? brokenRouter : target[key]) });
      try {
        await startAndFinishPublicRace(room, [a], settled);
        await room.removePlayer(room.playerFor(a).id);
        room.state.idleCleanupAt = Date.now() - 1;
        await room.onAlarm();
        expect(room.state.state).toBe(EXPIRED_ROOM_STATE);
        expect(room.state.pendingResults).toHaveLength(1);
        expect(room.state.pendingLobbyRelease?.attempts).toBe(1);
      } finally {
        room.env = realEnv;
        restoreD1();
      }

      room.state.pendingLobbyRelease.nextAttemptAt = Date.now() - 1;
      await room.onAlarm();
      expect(room.state.pendingLobbyRelease).toBeNull();
    }, { stubRelease: false });

    expect((await routerStub.pick("medium")).roomId).not.toBe(roomId);
  });

  it("does not resurrect deleted storage if reclaimRoom runs while releaseLobby RPC is in flight", async () => {
    const a = makeConn("a");
    await withPublicRoom([a], async (room, { settled }) => {
      await join(room, a, "Alice", { difficulty: "medium" });
      const restoreD1 = breakD1(room);
      await startAndFinishPublicRace(room, [a], settled);
      room.state.postFinishCleanupAt = Date.now() - 1;
      await room.onAlarm();
      restoreD1();

      // Drain the outbox so the expired stub is ready to be deleted on idleCleanupAt.
      room.state.pendingResults[0].nextAttemptAt = Date.now() - 1;
      await room.onAlarm();
      expect(room.state.state).toBe(EXPIRED_ROOM_STATE);
      expect(room.state.pendingResults).toEqual([]);

      let rejectRelease;
      const releaseGate = new Promise((_resolve, reject) => { rejectRelease = reject; });
      const realEnv = room.env;
      const slowFailingRouter = {
        idFromName: (n) => realEnv.LobbyRouter.idFromName(n),
        get: () => ({ release: () => releaseGate }),
      };
      room.releaseLobby = Object.getPrototypeOf(room).releaseLobby.bind(room);
      room.env = new Proxy(realEnv, { get: (target, key) => (key === "LobbyRouter" ? slowFailingRouter : target[key]) });
      try {
        const joiner = makeConn("joiner");
        const connectPromise = room.onConnect(joiner, {});
        await tick(5);

        // Interleave idle-cleanup reclaimRoom while stub.release() is still in flight.
        room.state.idleCleanupAt = Date.now() - 1;
        await room.onAlarm();
        expect(await room.ctx.storage.get("state")).toBeUndefined();
        expect(await room.ctx.storage.getAlarm()).toBeNull();

        rejectRelease(new Error("router down mid-reclaim (test)"));
        await connectPromise;

        expect(joiner.lastOf(ROOM_EXPIRED_TYPE)).toBeTruthy();
        expect(joiner.closed).not.toBeNull();
        expect(room.state.pendingLobbyRelease).toBeNull();
        expect(await room.ctx.storage.get("state")).toBeUndefined();
        expect(await room.ctx.storage.getAlarm()).toBeNull();
      } finally {
        room.env = realEnv;
      }
    });
  });

  it("does not resurrect deleted storage if reclaimRoom runs while handleHello releaseLobby RPC is in flight", async () => {
    const a = makeConn("a");
    await withPublicRoom([a], async (room, { settled }) => {
      await join(room, a, "Alice", { difficulty: "medium" });
      await startAndFinishPublicRace(room, [a], settled);

      let rejectRelease;
      const releaseGate = new Promise((_resolve, reject) => { rejectRelease = reject; });
      const realEnv = room.env;
      const slowFailingRouter = {
        idFromName: (n) => realEnv.LobbyRouter.idFromName(n),
        get: () => ({ release: () => releaseGate }),
      };
      room.releaseLobby = Object.getPrototypeOf(room).releaseLobby.bind(room);
      room.env = new Proxy(realEnv, { get: (target, key) => (key === "LobbyRouter" ? slowFailingRouter : target[key]) });
      try {
        const newcomer = makeConn("newcomer");
        const helloPromise = room.handleHello(newcomer, {
          type: "hello", playerId: crypto.randomUUID(), handle: "Late", deviceId: "dev-Late", difficulty: "medium",
        });
        await tick(5);

        // Interleave post-finish cleanup reclaimRoom while handleHello's releaseLobby RPC is in flight.
        await room.reclaimRoom(Date.now());
        expect(await room.ctx.storage.get("state")).toBeUndefined();
        expect(await room.ctx.storage.getAlarm()).toBeNull();

        rejectRelease(new Error("router down mid-hello (test)"));
        await helloPromise;

        expect(room.state.pendingLobbyRelease).toBeNull();
        expect(await room.ctx.storage.get("state")).toBeUndefined();
        expect(await room.ctx.storage.getAlarm()).toBeNull();
      } finally {
        room.env = realEnv;
      }
    });
  });

  it("disarms the alarm when public idle cleanup deletes state on the same tick drainRaceResults empties the outbox", async () => {
    const a = makeConn("a");
    await withPublicRoom([a], async (room, { settled }) => {
      await join(room, a, "Alice", { difficulty: "medium" });
      const restore = breakD1(room);
      await startAndFinishPublicRace(room, [a], settled);
      expect(room.state.pendingResults).toHaveLength(1);

      room.state.postFinishCleanupAt = Date.now() - 1;
      await room.onAlarm();
      expect(room.state.state).toBe(EXPIRED_ROOM_STATE);
      expect(room.state.pendingResults).toHaveLength(1);

      // D1 recovers on the exact alarm tick where idleCleanupAt is also due:
      // drainRaceResults() re-arms an alarm at idleCleanupAt before idle
      // cleanup deletes storage, so idle cleanup must delete the alarm too.
      restore();
      const past = Date.now() - 1;
      room.state.pendingResults[0].nextAttemptAt = past;
      room.state.idleCleanupAt = past;
      await room.onAlarm();

      expect(await rowsForRoom(room.name)).toHaveLength(1);
      expect(await room.ctx.storage.get("state")).toBeUndefined();
      expect(await room.ctx.storage.getAlarm()).toBeNull();
    });
  });

  it("disarms the alarm when the 24h ceiling reclaims an empty public room", async () => {
    const a = makeConn("a");
    await withPublicRoom([a], async (room) => {
      await join(room, a, "Alice", { difficulty: "medium" });
      await room.removePlayer(room.playerFor(a).id);
      expect(room.state.players).toEqual([]);

      // Future idleCleanupAt keeps an alarm armed when the 24h ceiling fires.
      room.state.createdAt = Date.now() - ROOM_MAX_AGE_MS - 1000;
      room.state.idleCleanupAt = Date.now() + 60_000;
      await room.scheduleNextAlarm();
      expect(await room.ctx.storage.getAlarm()).not.toBeNull();

      await room.onAlarm();
      expect(await room.ctx.storage.get("state")).toBeUndefined();
      expect(await room.ctx.storage.getAlarm()).toBeNull();
    });
  });

  it("holds off while a captcha challenge is still open, then cleans up once it settles", async () => {
    const fast = makeConn("fast");
    await withPublicRoom([fast], async (room, { settled }) => {
      await join(room, fast, "Fast", { difficulty: "medium" });
      room.state.autoStartDeadline = Date.now() - 1;
      await room.onAlarm();
      await runCountdown(room);

      // Finish immediately (under the 500ms/problem superhuman trigger) so a
      // captcha challenge holds the row.
      room.state.raceStartedAt = Date.now();
      for (let i = 0; i < room.state.raceLength; i++) {
        await answerCorrectly(room, fast);
      }
      await settled();
      expect(room.state.state).toBe("finished");
      const [pid, challenge] = Object.entries(room.state.captchaChallenges)[0];
      expect(challenge).toBeTruthy();
      expect(challenge.deadline).toBeGreaterThan(Date.now());

      // Even if postFinishCleanupAt is already past, cleanup must wait for the
      // challenge deadline (and not hot-loop an alarm in the past).
      room.state.postFinishCleanupAt = Date.now() - 1;
      expect(room.postFinishCleanupDeadline()).toBe(challenge.deadline);
      await room.onAlarm();
      expect(room.state.state).toBe("finished");
      expect(fast.closed).toBeNull();
      expect(room.state.captchaChallenges[pid]).toBeTruthy();
      expect(await room.ctx.storage.getAlarm()).toBe(challenge.deadline);

      // When the captcha deadline passes, the challenge settles its suspect
      // row AND post-finish cleanup reclaims the room in the same alarm.
      challenge.deadline = Date.now() - 1;
      await room.onAlarm();
      expect(fast.closed).not.toBeNull();
      expect(fast.lastOf(ROOM_EXPIRED_TYPE)).toBeTruthy();
      expect(await room.ctx.storage.get("state")).toBeUndefined();

      const rows = await rowsForRoom(room.name);
      expect(rows).toHaveLength(1);
      expect(rows[0].suspect).toBe(1);
      expect(rows[0].suspect_reason).toBe("captcha_timeout");
    });
  });

  it("arms post-finish cleanup on load for a pre-deploy finished room missing the deadline", async () => {
    const name = "m-pfc-legacy-" + crypto.randomUUID();
    const a = makeConn("a");
    await withRoom(env.PublicRaceRoom, name, [a], async (room) => {
      await join(room, a, "Alice", { difficulty: "medium" });
      room.state.state = "finished";
      room.state.autoStartDeadline = null;
      delete room.state.postFinishCleanupAt;
      await room.ctx.storage.put("state", room.state);
      await room.ctx.storage.deleteAlarm();

      // Simulate a cold wake after deploy.
      await room.onStart();
      expect(room.state.postFinishCleanupAt).toBeGreaterThan(Date.now());
      expect(await room.ctx.storage.getAlarm()).toBe(room.state.postFinishCleanupAt);

      room.state.postFinishCleanupAt = Date.now() - 1;
      await room.onAlarm();
      expect(a.closed).not.toBeNull();
      expect(await room.ctx.storage.get("state")).toBeUndefined();
    });
  });

  it("evicts a real WebSocket client and refuses stale-pass reconnect without re-minting storage", async () => {
    const name = "m-pfc-e2e-" + crypto.randomUUID();
    const pass = await issueAdmissionPass(env, name, "public");
    const res = await SELF.fetch(
      `https://cleanup.test/parties/public-race-room/${name}?admission=${encodeURIComponent(pass)}`,
      { headers: { Upgrade: "websocket" } },
    );
    expect(res.status).toBe(101);
    const ws = res.webSocket;
    const messages = [];
    let closed = false;
    ws.addEventListener("message", (e) => { messages.push(JSON.parse(e.data)); });
    ws.addEventListener("close", () => { closed = true; });
    ws.accept();

    ws.send(JSON.stringify({
      type: "hello",
      playerId: crypto.randomUUID(),
      handle: "Camper",
      deviceId: "dev-camper",
      difficulty: "medium",
    }));
    for (let i = 0; i < 100 && !messages.some((m) => m.type === "hello-ack"); i++) await tick(10);
    expect(messages.some((m) => m.type === "hello-ack")).toBe(true);

    // Finish the race and fire post-finish cleanup while the real socket stays open.
    const stub = env.PublicRaceRoom.get(env.PublicRaceRoom.idFromName(name));
    await runInDurableObject(stub, async (room) => {
      room.state.autoStartDeadline = Date.now() - 1;
      await room.onAlarm();
      await runCountdown(room);
      room.state.raceStartedAt = Date.now() - 8000;
      const human = room.state.players.find((p) => !p.isBot);
      human.score = room.state.raceLength;
      human.finishMs = 8000;
      room.finishRace(8000);
      await room.persistResults();
      await room.persist();

      room.state.postFinishCleanupAt = Date.now() - 1;
      await room.onAlarm();
      expect(await room.ctx.storage.get("state")).toBeUndefined();
      expect(await room.ctx.storage.getAlarm()).toBeNull();
    });

    for (let i = 0; i < 100 && !closed; i++) await tick(10);
    expect(closed).toBe(true);
    expect(messages.some((m) => m.type === ROOM_EXPIRED_TYPE && m.roomId === name)).toBe(true);

    // Because POST_FINISH_CLEANUP_MS >= ADMISSION_PASS_TTL_MS, the original
    // pass is stale by cleanup time and cannot re-mint the deleted room.
    expect(POST_FINISH_CLEANUP_MS).toBeGreaterThanOrEqual(ADMISSION_PASS_TTL_MS);
    const stalePass = await issueAdmissionPass(env, name, "public", {
      now: Date.now() - POST_FINISH_CLEANUP_MS - 1000,
    });
    const retry = await SELF.fetch(
      `https://cleanup.test/parties/public-race-room/${name}?admission=${encodeURIComponent(stalePass)}`,
      { headers: { Upgrade: "websocket" } },
    );
    expect(retry.status).toBe(101);
    const retryWs = retry.webSocket;
    const retryMsgs = [];
    let retryClosed = false;
    retryWs.addEventListener("message", (e) => { retryMsgs.push(JSON.parse(e.data)); });
    retryWs.addEventListener("close", () => { retryClosed = true; });
    retryWs.accept();
    for (let i = 0; i < 100 && !retryClosed; i++) await tick(10);
    expect(retryMsgs).toEqual([{ type: ROOM_EXPIRED_TYPE, reason: INVITE_EXPIRED_REASON, roomId: name }]);
    expect(retryClosed).toBe(true);

    const storedAfter = await runInDurableObject(stub, (_room, ctx) => ctx.storage.get("state"));
    expect(storedAfter).toBeUndefined();
  });
});

describe("RaceRoom (private) — post-finish rematch semantics unaffected", () => {
  it("does not evict finished private rooms at POST_FINISH_CLEANUP_MS and still allows rematch", async () => {
    const host = makeConn("host");
    const guest = makeConn("guest");
    await withPrivateRoom([host, guest], async (room) => {
      await join(room, host, "Host");
      await join(room, guest, "Guest");
      await room.handleStartRace(host);
      await runCountdown(room);
      await raceToFinish(room, [host, guest]);
      expect(room.state.state).toBe("finished");
      expect(room.state.postFinishCleanupAt).toBeUndefined();

      // Past Quick Match's post-finish window, well inside private room's 30m
      // idle winddown: sockets stay open and host can reconfigure + rematch.
      expect(POST_FINISH_CLEANUP_MS).toBeLessThan(PRIVATE_ROOM_IDLE_MS);
      room.state.lastActivityAt = Date.now() - POST_FINISH_CLEANUP_MS - 60_000;
      await room.onAlarm();

      expect(room.state.state).toBe("finished");
      expect(host.closed).toBeNull();
      expect(guest.closed).toBeNull();
      expect(host.sent.some((m) => m.type === ROOM_EXPIRED_TYPE)).toBe(false);
      expect(await room.ctx.storage.get("state")).toBeTruthy();

      await room.handleSetConfig(host, { type: "set-config", difficulty: "hard", raceLength: 12 });
      expect(room.state.difficulty).toBe("hard");
      expect(room.state.raceLength).toBe(12);

      await room.handleRematch(host);
      expect(room.state.state).toBe("lobby");
      expect(room.state.players).toHaveLength(2);
    });
  });
});
