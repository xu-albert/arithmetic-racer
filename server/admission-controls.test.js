import { describe, it, expect, vi, afterEach } from "vitest";
import { env, SELF, runInDurableObject } from "cloudflare:test";
import worker from "./server.js";
import { issueAdmissionPass, ADMISSION_NONCE_HEADER } from "./admission-pass.js";
import { EXPIRED_ROOM_TTL_MS, IDLE_CLEANUP_MS, UNJOINED_ROOM_IDLE_MS } from "./room.js";
import {
  EXPIRED_ROOM_STATE, ROOM_EXPIRED_TYPE, INVITE_EXPIRED_REASON, INVITE_INVALID_REASON,
} from "../public/src/room-expiry.js";

const MINUTE = 60 * 1000;
const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));

const privateRoom = (name) => env.RaceRoom.get(env.RaceRoom.idFromName(name));
const publicRoom = (name) => env.PublicRaceRoom.get(env.PublicRaceRoom.idFromName(name));

/** A pass for `name` issued `ageMs` ago; past ADMISSION_PASS_TTL_MS it is stale. */
const passAged = (name, mode, ageMs, incarnation = null) =>
  issueAdmissionPass(env, name, mode, { now: Date.now() - ageMs, incarnation });

/**
 * Runs a rate-limit flood inside one limiter window. The local ratelimit
 * simulator buckets by `floor(now / period)`, so a flood that straddles a
 * minute boundary sees its counter reset partway; when that happens the flood
 * is re-run once on a fresh key (`attempt` picks the address), which a 60s
 * window cannot cross twice in a test's span.
 */
async function inOneWindow(flood) {
  for (let attempt = 0; ; attempt++) {
    const epoch = Math.floor(Date.now() / MINUTE);
    const result = await flood(attempt);
    if (Math.floor(Date.now() / MINUTE) === epoch || attempt > 0) return result;
  }
}

const partyUrl = (party, roomId, admission) =>
  `https://admission.test/parties/${party}/${roomId}${admission ? `?admission=${encodeURIComponent(admission)}` : ""}`;

async function open(party, roomId, admission, extraHeaders = {}) {
  const res = await SELF.fetch(partyUrl(party, roomId, admission), {
    headers: { Upgrade: "websocket", ...extraHeaders },
  });
  expect(res.status).toBe(101);
  const ws = res.webSocket;
  const messages = [];
  let closed = false;
  ws.addEventListener("message", (event) => messages.push(JSON.parse(event.data)));
  ws.addEventListener("close", () => { closed = true; });
  ws.accept();
  return {
    messages,
    get closed() { return closed; },
    hello(handle, racerId = crypto.randomUUID()) {
      ws.send(JSON.stringify({ type: "hello", playerId: racerId, handle, deviceId: crypto.randomUUID() }));
    },
    async wait(predicate) {
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        const found = messages.find(predicate);
        if (found) return found;
        await tick(5);
      }
      throw new Error(`timed out; saw ${JSON.stringify(messages.map((m) => m.type))}`);
    },
    close() {
      try { ws.close(); } catch { /* already closed */ }
    },
  };
}

/** Refused, told why, and closed — by default before the room ever ran. */
async function expectRefused(client, roomId, reason, { atHello = false } = {}) {
  const refusal = await client.wait((m) => m.type === ROOM_EXPIRED_TYPE);
  expect(refusal).toEqual({ type: ROOM_EXPIRED_TYPE, reason, roomId });
  for (let i = 0; i < 100 && !client.closed; i++) await tick(5);
  expect(client.closed).toBe(true);
  expect(client.messages.some((m) => m.type === "state")).toBe(atHello);
  expect(client.messages.some((m) => m.type === "hello-ack")).toBe(false);
}

async function storedState(stub) {
  return runInDurableObject(stub, (_room, state) => state.storage.get("state"));
}

describe("nothing without a pass creates a room or takes a new seat", () => {
  it("refuses a pass-less socket to a room that does not exist, and leaves the name unminted", async () => {
    const name = `adm-nopass-${crypto.randomUUID()}`;
    await expectRefused(await open("race-room", name), name, INVITE_EXPIRED_REASON);
    // Nothing was written under the name, so a real creation still gets it.
    expect(await privateRoom(name).reserveRoomName()).toEqual(expect.any(String));
  });

  it("refuses a plain request without a pass before the room can mint state", async () => {
    const name = `adm-get-${crypto.randomUUID()}`;
    expect((await SELF.fetch(partyUrl("race-room", name))).status).toBe(403);
    expect(await privateRoom(name).reserveRoomName()).toEqual(expect.any(String));
  });

  it("never creates a public room at a name the matchmaker did not hand out", async () => {
    const name = `m-adm-${crypto.randomUUID()}`;
    expect((await SELF.fetch(partyUrl("public-race-room", name))).status).toBe(403);
    await expectRefused(await open("public-race-room", name), name, INVITE_EXPIRED_REASON);
    // A private pass for the same name is the wrong mode: no pass at all.
    const privatePass = await issueAdmissionPass(env, name, "private");
    await expectRefused(await open("public-race-room", name, privatePass), name, INVITE_EXPIRED_REASON);
    expect(await storedState(publicRoom(name))).toBeUndefined();
  });

  it("refuses a new entrant with no pass for the room at hello, even while it is live", async () => {
    const name = `adm-other-${crypto.randomUUID()}`;
    const incarnation = await privateRoom(name).reserveRoomName();
    expect(incarnation).toEqual(expect.any(String));
    const host = await open("race-room", name, await issueAdmissionPass(env, name, "private", { incarnation }));
    host.hello("Host");
    await host.wait((m) => m.type === "hello-ack");

    const elsewhere = await issueAdmissionPass(env, `adm-elsewhere-${crypto.randomUUID()}`, "private");
    for (const admission of [elsewhere, undefined]) {
      const stranger = await open("race-room", name, admission);
      await stranger.wait((m) => m.type === "state");
      stranger.hello("Stranger");
      await expectRefused(stranger, name, INVITE_INVALID_REASON, { atHello: true });
    }
    await runInDurableObject(privateRoom(name), async (room) => {
      expect(room.state.players.map((p) => p.handle)).toEqual(["Host"]);
    });
    host.close();
  });

  it("does not let a pass-less socket keep a room nobody has joined alive", async () => {
    const name = `adm-unjoined-${crypto.randomUUID()}`;
    expect(await privateRoom(name).reserveRoomName()).toEqual(expect.any(String));
    const before = (await storedState(privateRoom(name))).lastActivityAt;
    await tick(5);
    await expectRefused(await open("race-room", name), name, INVITE_INVALID_REASON);
    const after = await storedState(privateRoom(name));
    expect(after.unjoined).toBe(true);
    expect(after.lastActivityAt).toBe(before);
  });

  it("refuses any other routable party outright", async () => {
    const pass = await issueAdmissionPass(env, "medium", "private");
    expect((await SELF.fetch(partyUrl("lobby-router", "medium", pass))).status).toBe(403);
  });

  it("caps room creation attempts from one IP", async () => {
    const responses = await inOneWindow(async (attempt) => {
      const flood = [];
      for (let i = 0; i < 11; i++) {
        flood.push(await SELF.fetch("https://admission.test/api/rooms", {
          method: "POST",
          headers: { "cf-connecting-ip": `203.0.113.${77 + attempt}` },
        }));
      }
      return flood;
    });
    expect(responses.slice(0, 10).every((response) => response.status === 200)).toBe(true);
    expect(responses[10].status).toBe(429);
    expect(responses[10].headers.get("retry-after")).toBe("60");
  });

  it("caps room creation from one IPv6 /64, however its addresses rotate", async () => {
    const create = (ip) => SELF.fetch("https://admission.test/api/rooms", {
      method: "POST",
      headers: { "cf-connecting-ip": ip },
    });
    const statuses = await inOneWindow(async (attempt) => {
      const flood = [];
      for (let i = 0; i < 11; i++) flood.push((await create(`2001:db8:77:${1 + 2 * attempt}::${(i + 1).toString(16)}`)).status);
      return flood;
    });
    expect(statuses.slice(0, 10).every((status) => status === 200)).toBe(true);
    expect(statuses[10]).toBe(429);
    expect((await create("2001:db8:77:2::1")).status).toBe(200);
  });

  it("caps /parties/* requests from one IPv6 /64, however its addresses rotate", async () => {
    const { statuses, retryAfter } = await inOneWindow(async (attempt) => {
      const send = (i) => SELF.fetch(partyUrl("lobby-router", `adm-flood-${i}`), {
        headers: { "cf-connecting-ip": `2001:db8:88:${1 + 2 * attempt}::${(i + 1).toString(16)}` },
      });
      // Batch the first 300 within-window calls so slow CI runners finish well
      // inside one 60s limiter bucket and the timeout, even if inOneWindow
      // retries once across a minute boundary.
      const flood = [];
      for (let base = 0; base < 300; base += 25) {
        const batch = await Promise.all(
          Array.from({ length: 25 }, (_, offset) => send(base + offset)),
        );
        for (const res of batch) flood.push(res.status);
      }
      const last = await send(300);
      flood.push(last.status);
      return { statuses: flood, retryAfter: last.headers.get("retry-after") };
    });
    expect(retryAfter).toBe("60");
    expect(statuses.slice(0, 300).every((status) => status === 403)).toBe(true);
    expect(statuses[300]).toBe(429);
    const neighbour = await SELF.fetch(partyUrl("lobby-router", "adm-flood-neighbour"), {
      headers: { "cf-connecting-ip": "2001:db8:88:2::1" },
    });
    expect(neighbour.status).toBe(403);
  }, 60_000);
});

describe("a seat is its own admission", () => {
  it("lets a seated racer reconnect with no pass at all", async () => {
    const name = `adm-seat-${crypto.randomUUID()}`;
    const incarnation = await privateRoom(name).reserveRoomName();
    expect(incarnation).toEqual(expect.any(String));
    const racerId = crypto.randomUUID();
    const first = await open("race-room", name, await issueAdmissionPass(env, name, "private", { incarnation }));
    first.hello("Host", racerId);
    const { playerId } = await first.wait((m) => m.type === "hello-ack");
    first.close();
    await tick(50);

    // What a page opened before passes existed sends after a deploy drops it:
    // the same racerId, and no admission param at all. The seat is on its
    // reconnect grace, and presenting its racerId reclaims it.
    const back = await open("race-room", name);
    back.hello("Host", racerId);
    expect((await back.wait((m) => m.type === "hello-ack")).playerId).toBe(playerId);
    await runInDurableObject(privateRoom(name), async (room) => {
      expect(room.state.players).toHaveLength(1);
      expect(room.state.disconnectDeadlines).toEqual({});
    });
    back.close();
  });
});

describe("a pass's expiry bounds only creating or reviving a room", () => {
  it("lets a 30-minute-old invite join a live room", async () => {
    const name = `adm-old-invite-${crypto.randomUUID()}`;
    const incarnation = await privateRoom(name).reserveRoomName();
    expect(incarnation).toEqual(expect.any(String));
    const host = await open("race-room", name, await issueAdmissionPass(env, name, "private", { incarnation }));
    host.hello("Host");
    await host.wait((m) => m.type === "hello-ack");

    const guest = await open("race-room", name, await passAged(name, "private", 30 * MINUTE, incarnation));
    guest.hello("Guest");
    await guest.wait((m) => m.type === "hello-ack");
    await runInDurableObject(privateRoom(name), async (room) => {
      expect(room.state.players.map((p) => p.handle).sort()).toEqual(["Guest", "Host"]);
    });
    host.close();
    guest.close();
  });

  it("lets a Quick Match seat reconnect on an 11-minute-old pass", async () => {
    const name = `m-adm-${crypto.randomUUID()}`;
    const incarnation = crypto.randomUUID();
    const racerId = crypto.randomUUID();
    const first = await open("public-race-room", name, await issueAdmissionPass(env, name, "public", { incarnation }));
    first.hello("Racer", racerId);
    const { playerId } = await first.wait((m) => m.type === "hello-ack");
    first.close();
    await tick(50);

    const back = await open("public-race-room", name, await passAged(name, "public", 11 * MINUTE, incarnation));
    back.hello("Racer", racerId);
    expect((await back.wait((m) => m.type === "hello-ack")).playerId).toBe(playerId);
    back.close();
  });

  it("does not let a stale pass create a room", async () => {
    const name = `adm-stale-create-${crypto.randomUUID()}`;
    const stale = await passAged(name, "private", 11 * MINUTE);
    await expectRefused(await open("race-room", name, stale), name, INVITE_EXPIRED_REASON);
    expect((await SELF.fetch(partyUrl("race-room", name, stale))).status).toBe(403);
    expect(await privateRoom(name).reserveRoomName()).toEqual(expect.any(String));

    const publicName = `m-adm-stale-${crypto.randomUUID()}`;
    const stalePublic = await passAged(publicName, "public", 11 * MINUTE);
    await expectRefused(await open("public-race-room", publicName, stalePublic), publicName, INVITE_EXPIRED_REASON);
    expect(await storedState(publicRoom(publicName))).toBeUndefined();
  });

  it("does not let a stale pass revive a room that is gone, though a fresh one may", async () => {
    const name = `adm-stale-revive-${crypto.randomUUID()}`;
    expect(await privateRoom(name).reserveRoomName()).toEqual(expect.any(String));
    await runInDurableObject(privateRoom(name), async (room) => {
      if (!room.state) await room.onStart();
      await room.expireRoom();
      // Old enough that onStart would clear the tombstone for a new room.
      room.state.expiredAt = Date.now() - EXPIRED_ROOM_TTL_MS - 1000;
      await room.persist();
    });

    const stale = await passAged(name, "private", 11 * MINUTE);
    await expectRefused(await open("race-room", name, stale), name, INVITE_EXPIRED_REASON);
    expect((await storedState(privateRoom(name))).state).toBe(EXPIRED_ROOM_STATE);

    expect((await SELF.fetch(partyUrl("race-room", name, await issueAdmissionPass(env, name, "private")))).status)
      .toBe(404);
    expect((await storedState(privateRoom(name))).state).toBe("lobby");
  });

  it("still refuses a stale pass when the room's instance carries no name of its own", async () => {
    // An alarm can wake a room on an id with no name, and every request after
    // it lands on that instance. Its name is then only partyserver's stored
    // record, which a refusal — running before partyserver initializes — has
    // to read for itself.
    const name = `adm-nameless-${crypto.randomUUID()}`;
    const nameless = env.RaceRoom.get(env.RaceRoom.idFromString(env.RaceRoom.idFromName(name).toString()));
    await runInDurableObject(nameless, async (room, state) => {
      expect(state.id.name).toBeUndefined();
      await state.storage.put({
        state: { ...room.freshState(name), state: EXPIRED_ROOM_STATE, expiredAt: Date.now(), lastActivityAt: null },
        __ps_name: name,
      });
    });

    const stale = await passAged(name, "private", 11 * MINUTE);
    await expectRefused(await open("race-room", name, stale), name, INVITE_EXPIRED_REASON);
    await expectRefused(await open("race-room", name), name, INVITE_EXPIRED_REASON);
  });

  it("lets nothing that bypassed the Worker's check create a room", async () => {
    const name = `adm-bypass-${crypto.randomUUID()}`;
    const res = await privateRoom(name).fetch(new Request(partyUrl("race-room", name)));
    expect(res.status).toBe(403);
    expect(await privateRoom(name).reserveRoomName()).toEqual(expect.any(String));
  });
});

describe("a pass is bound to one room incarnation", () => {
  it("rejects incarnation 1's pass (fresh and stale) once incarnation 2 reuses the room name", async () => {
    const name = `adm-inc-reuse-${crypto.randomUUID()}`;

    // Incarnation 1 is reserved, played, and winds down.
    const inc1 = await privateRoom(name).reserveRoomName();
    expect(inc1).toEqual(expect.any(String));
    const pass1Fresh = await issueAdmissionPass(env, name, "private", { incarnation: inc1 });
    const pass1Stale = await passAged(name, "private", 30 * MINUTE, inc1);

    const creator1 = await open("race-room", name, pass1Fresh);
    creator1.hello("FirstHost");
    await creator1.wait((m) => m.type === "hello-ack");
    creator1.close();
    await tick(20);

    await runInDurableObject(privateRoom(name), async (room) => {
      await room.expireRoom();
    });
    expect((await storedState(privateRoom(name))).state).toBe(EXPIRED_ROOM_STATE);

    // Incarnation 2 reuses the same room name for a stranger.
    const inc2 = await privateRoom(name).reserveRoomName();
    expect(inc2).toEqual(expect.any(String));
    expect(inc2).not.toBe(inc1);
    const pass2 = await issueAdmissionPass(env, name, "private", { incarnation: inc2 });

    // Before the stranger even joins: neither fresh nor stale pass1 can enter
    // or bump the unjoined room's idle clock.
    const beforeActivity = (await storedState(privateRoom(name))).lastActivityAt;
    await tick(5);
    await expectRefused(await open("race-room", name, pass1Fresh), name, INVITE_EXPIRED_REASON);
    await expectRefused(await open("race-room", name, pass1Stale), name, INVITE_EXPIRED_REASON);
    expect((await storedState(privateRoom(name))).lastActivityAt).toBe(beforeActivity);

    // Stranger joins incarnation 2 with pass2.
    const stranger = await open("race-room", name, pass2);
    stranger.hello("StrangerHost");
    await stranger.wait((m) => m.type === "hello-ack");

    // Even with a human seated in incarnation 2, incarnation 1's passes are
    // refused before receiving publicState() or seating anyone.
    await expectRefused(await open("race-room", name, pass1Fresh), name, INVITE_EXPIRED_REASON);
    await expectRefused(await open("race-room", name, pass1Stale), name, INVITE_EXPIRED_REASON);

    // Stranger's friend carrying incarnation 2's pass joins normally.
    const friend = await open("race-room", name, pass2);
    friend.hello("Friend");
    await friend.wait((m) => m.type === "hello-ack");

    await runInDurableObject(privateRoom(name), async (room) => {
      expect(room.state.players.map((p) => p.handle).sort()).toEqual(["Friend", "StrangerHost"]);
    });
    stranger.close();
    friend.close();
  });

  it("blocks an unjoined room's still-fresh pass from reviving the tombstone or entering incarnation 2", async () => {
    const name = `adm-inc-unjoined-${crypto.randomUUID()}`;
    const inc1 = await privateRoom(name).reserveRoomName();
    const pass1 = await issueAdmissionPass(env, name, "private", { incarnation: inc1 });

    // Unjoined room winds down after 2 minutes while pass1's 10-minute TTL is
    // still fresh.
    await runInDurableObject(privateRoom(name), async (room) => {
      if (!room.state) await room.onStart();
      room.state.lastActivityAt = Date.now() - UNJOINED_ROOM_IDLE_MS - 1000;
      await room.onAlarm();
      expect(room.state.state).toBe(EXPIRED_ROOM_STATE);
    });

    // Still-fresh pass1 cannot revive the tombstone.
    await expectRefused(await open("race-room", name, pass1), name, INVITE_EXPIRED_REASON);
    expect((await SELF.fetch(partyUrl("race-room", name, pass1))).status).toBe(403);
    expect((await storedState(privateRoom(name))).state).toBe(EXPIRED_ROOM_STATE);

    // Stranger reserves the same name for incarnation 2; pass1 is still refused
    // while incarnation 2's pass works.
    const inc2 = await privateRoom(name).reserveRoomName();
    expect(inc2).not.toBe(inc1);
    const pass2 = await issueAdmissionPass(env, name, "private", { incarnation: inc2 });
    await expectRefused(await open("race-room", name, pass1), name, INVITE_EXPIRED_REASON);

    const creator2 = await open("race-room", name, pass2);
    creator2.hello("Creator2");
    await creator2.wait((m) => m.type === "hello-ack");
    creator2.close();
  });

  it("preserves a private room's incarnation across the 5-minute empty-room cleanup", async () => {
    const name = `adm-inc-cleanup-${crypto.randomUUID()}`;
    const inc = await privateRoom(name).reserveRoomName();
    const pass = await issueAdmissionPass(env, name, "private", { incarnation: inc });

    // Host joins, quits in the lobby, and the room undergoes 5-minute cleanup
    // while still inside its 30-minute idle lifetime.
    const first = await open("race-room", name, pass);
    first.hello("Host");
    await first.wait((m) => m.type === "hello-ack");
    await runInDurableObject(privateRoom(name), async (room) => {
      room.state.players = [];
      room.state.idleCleanupAt = Date.now() - IDLE_CLEANUP_MS;
      await room.onAlarm();
      expect(room.state.state).toBe("lobby");
      expect(room.state.incarnation).toBe(inc);
    });
    first.close();

    // The same invite link still admits a returning player until winddown.
    const returning = await open("race-room", name, pass);
    returning.hello("ReturningHost");
    await returning.wait((m) => m.type === "hello-ack");
    returning.close();
  });

  it("is backwards-safe for pre-deploy live rooms while rejecting legacy passes on new rooms", async () => {
    // 1. Pre-deploy live room (no incarnation stored) still admits a pre-deploy
    //    pass (no incarnation in payload).
    const legacyName = `adm-inc-legacy-live-${crypto.randomUUID()}`;
    await runInDurableObject(privateRoom(legacyName), async (room) => {
      const legacyState = { ...room.freshState(legacyName) };
      delete legacyState.incarnation;
      room.state = legacyState;
      await room.persist();
    });
    const legacyPass = await issueAdmissionPass(env, legacyName, "private");
    const legacyGuest = await open("race-room", legacyName, legacyPass);
    legacyGuest.hello("LegacyGuest");
    await legacyGuest.wait((m) => m.type === "hello-ack");
    legacyGuest.close();

    // 2. Post-deploy reserved room (has incarnation) rejects a legacy pass with
    //    no incarnation nonce.
    const newName = `adm-inc-legacy-rejected-${crypto.randomUUID()}`;
    const inc = await privateRoom(newName).reserveRoomName();
    expect(inc).toEqual(expect.any(String));
    const noncelessPass = await issueAdmissionPass(env, newName, "private");
    await expectRefused(await open("race-room", newName, noncelessPass), newName, INVITE_EXPIRED_REASON);
  });

  it("strips a client-spoofed incarnation header before reaching the room", async () => {
    const name = `adm-inc-spoof-${crypto.randomUUID()}`;
    const inc = await privateRoom(name).reserveRoomName();
    const otherIncPass = await issueAdmissionPass(env, name, "private", { incarnation: crypto.randomUUID() });

    // Spoofing the header alongside a wrong-incarnation pass fails: the Worker
    // overwrites the header with the pass's verified nonce.
    await expectRefused(
      await open("race-room", name, otherIncPass, { [ADMISSION_NONCE_HEADER]: inc }),
      name,
      INVITE_EXPIRED_REASON,
    );
    // Spoofing the header with no pass at all fails too.
    await expectRefused(
      await open("race-room", name, undefined, { [ADMISSION_NONCE_HEADER]: inc }),
      name,
      INVITE_INVALID_REASON,
    );
  });

  it("binds Quick Match rooms to their router-minted incarnation across reuse", async () => {
    const name = `m-adm-inc-${crypto.randomUUID()}`;
    const inc1 = crypto.randomUUID();
    const pass1Fresh = await issueAdmissionPass(env, name, "public", { incarnation: inc1 });
    const pass1Stale = await passAged(name, "public", 11 * MINUTE, inc1);

    // Incarnation 1: two players join with matching router-minted incarnation.
    const p1 = await open("public-race-room", name, pass1Fresh);
    const p1Secret = crypto.randomUUID();
    p1.hello("Alpha", p1Secret);
    await p1.wait((m) => m.type === "hello-ack");

    const p2 = await open("public-race-room", name, pass1Fresh);
    p2.hello("Beta");
    await p2.wait((m) => m.type === "hello-ack");

    // Reconnect with no pass still works for a seated Quick Match racer.
    p1.close();
    await tick(30);
    const p1Back = await open("public-race-room", name);
    p1Back.hello("Alpha", p1Secret);
    await p1Back.wait((m) => m.type === "hello-ack");
    p1Back.close();
    p2.close();
    await tick(30);

    // Idle cleanup reclaims the public room's storage.
    await runInDurableObject(publicRoom(name), async (room) => {
      room.state.players = [];
      room.state.idleCleanupAt = Date.now() - 1;
      await room.onAlarm();
      expect(await room.ctx.storage.get("state")).toBeUndefined();
    });

    // Incarnation 2 reuses the same name with a new router-minted incarnation.
    const inc2 = crypto.randomUUID();
    const pass2 = await issueAdmissionPass(env, name, "public", { incarnation: inc2 });
    const p3 = await open("public-race-room", name, pass2);
    p3.hello("Gamma");
    await p3.wait((m) => m.type === "hello-ack");

    // Incarnation 1's passes (fresh and stale) cannot enter incarnation 2.
    await expectRefused(await open("public-race-room", name, pass1Fresh), name, INVITE_EXPIRED_REASON);
    await expectRefused(await open("public-race-room", name, pass1Stale), name, INVITE_EXPIRED_REASON);

    // Incarnation 2's pass still admits matched players.
    const p4 = await open("public-race-room", name, pass2);
    p4.hello("Delta");
    await p4.wait((m) => m.type === "hello-ack");
    p3.close();
    p4.close();
  });

  it("rebinds a public room whose storage is only an empty stub holding pending results", async () => {
    const name = `m-adm-inc-stub-${crypto.randomUUID()}`;
    await runInDurableObject(publicRoom(name), async (room) => {
      if (!room.state) await room.onStart();
      room.state.players = [];
      room.state.incarnation = null;
      room.state.pendingResults = [{ playerId: "p-1", payload: {}, raceAt: Date.now(), nextAttemptAt: Date.now() + 60_000 }];
      await room.persist();
    });

    const inc2 = crypto.randomUUID();
    const pass2 = await issueAdmissionPass(env, name, "public", { incarnation: inc2 });
    const player = await open("public-race-room", name, pass2);
    player.hello("Racer");
    await player.wait((m) => m.type === "hello-ack");
    expect((await storedState(publicRoom(name))).incarnation).toBe(inc2);
    player.close();
  });

  describe("full HTTP route end-to-end incarnation binding", () => {
    afterEach(() => { vi.restoreAllMocks(); });

    it("POST /api/rooms mints incarnation-bound passes: pass 1 is rejected after winddown and reuse", async () => {
      const rolls = [0.23, 0.59, 0.81];
      let i = 0;
      vi.spyOn(Math, "random").mockImplementation(() => rolls[i++ % rolls.length]);

      const create = (ip) => worker.fetch(
        new Request("https://admission.test/api/rooms", {
          method: "POST",
          headers: { "cf-connecting-ip": ip },
        }),
        env,
        {},
      );

      const res1 = await create("198.51.100.11");
      expect(res1.status).toBe(200);
      const { roomId: roomId1, admissionPass: pass1 } = await res1.json();

      // Wind down the unjoined room on its short fuse.
      await runInDurableObject(privateRoom(roomId1), async (room) => {
        if (!room.state) await room.onStart();
        room.state.lastActivityAt = Date.now() - UNJOINED_ROOM_IDLE_MS - 1000;
        await room.onAlarm();
        expect(room.state.state).toBe(EXPIRED_ROOM_STATE);
      });

      // Reset pinned rolls so the second creation draws the exact same room name.
      i = 0;
      const res2 = await create("198.51.100.12");
      expect(res2.status).toBe(200);
      const { roomId: roomId2, admissionPass: pass2 } = await res2.json();
      expect(roomId2).toBe(roomId1);
      expect(pass2).not.toBe(pass1);

      // Stranger joins incarnation 2 with pass2; pass1 (still within 10m TTL)
      // is rejected and never seats or observes the room.
      const stranger = await open("race-room", roomId2, pass2);
      stranger.hello("Stranger");
      await stranger.wait((m) => m.type === "hello-ack");

      await expectRefused(await open("race-room", roomId2, pass1), roomId2, INVITE_EXPIRED_REASON);
      stranger.close();
    });

    it("POST /api/matchmake/join stays backwards-safe when LobbyRouter holds a pre-deploy room without an incarnation", async () => {
      const legacyRoomId = `h-legacy-${crypto.randomUUID()}`;
      const router = env.LobbyRouter.get(env.LobbyRouter.idFromName("hard"));
      await runInDurableObject(router, async (_inst, state) => {
        await state.storage.delete(["currentRoomId", "currentIncarnation"]);
        await state.storage.put("currentRoomId", legacyRoomId);
      });
      await runInDurableObject(publicRoom(legacyRoomId), async (room) => {
        const legacyState = { ...room.freshState(legacyRoomId) };
        delete legacyState.incarnation;
        room.state = legacyState;
        await room.persist();
      });

      const res = await SELF.fetch("https://admission.test/api/matchmake/join", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ difficulty: "hard", device_id: `dev-legacy-${crypto.randomUUID()}` }),
      });
      expect(res.status).toBe(200);
      const { roomId, admissionPass } = await res.json();
      expect(roomId).toBe(legacyRoomId);

      const player = await open("public-race-room", roomId, admissionPass);
      player.hello("LegacyQM");
      await player.wait((m) => m.type === "hello-ack");
      player.close();
    });
  });
});
