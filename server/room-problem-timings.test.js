// Per-answer timing capture in RaceRoom and PublicRaceRoom Durable Objects:
// live answers, wrong attempts, DNF partial timings, catch-up batch grading,
// rematch reset, and wire hygiene (problemTimings never broadcast).

import { describe, it, expect, beforeEach } from "vitest";
import { env, runInDurableObject } from "cloudflare:test";
import { publicPlayer } from "./room.js";

function makeConn(label) {
  return {
    label,
    id: "sock-" + crypto.randomUUID(),
    sent: [],
    state: { hasAdmissionPass: true },
    send(s) { this.sent.push(JSON.parse(s)); },
    setState(s) { this.state = s; },
  };
}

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

async function withRoom(binding, name, conns, fn) {
  const stub = binding.get(binding.idFromName(name));
  return runInDurableObject(stub, async (room, ctx) => {
    if (!room.state) await room.onStart();
    room.getConnections = () => connectionIterator(conns);
    const broadcasts = [];
    room.broadcast = (s) => {
      broadcasts.push(s);
      for (const c of conns) c.send(s);
    };
    try {
      return await fn(room, { broadcasts });
    } finally {
      await ctx.storage.deleteAlarm();
    }
  });
}

async function join(room, conn, handle, deviceId, extra = {}) {
  const playerId = crypto.randomUUID();
  await room.handleHello(conn, { type: "hello", playerId, handle, deviceId, ...extra });
  return playerId;
}

async function runCountdown(room) {
  for (let i = 0; i < 8 && room.state.state === "countdown"; i++) {
    room.state.countdownAt = Date.now() - 1;
    await room.onAlarm();
  }
}

beforeEach(async () => {
  await env.DB.exec("DELETE FROM race_results");
});

describe("RaceRoom — per-answer problem_timings capture", () => {
  it("persists cumulative timings for live answers, partial timings for DNFs, and clears on rematch", async () => {
    const host = makeConn("host");
    const guest = makeConn("guest");
    const roomName = "timings-live-" + crypto.randomUUID();

    await withRoom(env.RaceRoom, roomName, [host, guest], async (room, { broadcasts }) => {
      await join(room, host, "Host", "dev-host");
      await join(room, guest, "Guest", "dev-guest");
      await room.handleSetConfig(host, { type: "set-config", difficulty: "easy", raceLength: 5 });
      await room.handleStartRace(host);
      await runCountdown(room);
      expect(room.state.state).toBe("racing");

      // Backdate raceStartedAt so elapsed offsets are well above zero.
      const baseStart = Date.now() - 10_000;
      room.state.raceStartedAt = baseStart;

      // Host solves 2, makes a wrong attempt (must not record a timing), then finishes.
      for (let i = 0; i < 2; i++) {
        room.state.raceStartedAt = Date.now() - (i + 1) * 1000;
        await room.handleAnswer(host, { type: "answer", value: String(room.state.problemSequence[i].answer) });
      }
      await room.handleAnswer(host, { type: "answer", value: "999999" });

      // Guest solves 2 problems, then quits mid-race (partial timings kept).
      for (let i = 0; i < 2; i++) {
        room.state.raceStartedAt = Date.now() - (i + 3) * 1000;
        await room.handleAnswer(guest, { type: "answer", value: String(room.state.problemSequence[i].answer) });
      }
      await room.handleQuit(guest);

      for (let i = 2; i < 5; i++) {
        room.state.raceStartedAt = Date.now() - (i + 4) * 1000;
        await room.handleAnswer(host, { type: "answer", value: String(room.state.problemSequence[i].answer) });
      }

      expect(room.state.state).toBe("finished");

      // Wire hygiene: problemTimings must never appear on publicPlayer or any broadcast.
      for (const p of room.state.players) {
        expect(publicPlayer(p).problemTimings).toBeUndefined();
      }
      for (const raw of broadcasts) {
        expect(raw).not.toContain("problemTimings");
      }

      const { results } = await env.DB.prepare(
        "SELECT device_id, finished, finish_time_ms, problems_correct, problem_timings FROM race_results WHERE room_id = ?"
      ).bind(room.state.id).all();
      const byDevice = new Map(results.map((r) => [r.device_id, r]));

      const hostRow = byDevice.get("dev-host");
      expect(hostRow.finished).toBe(1);
      const hostTimings = JSON.parse(hostRow.problem_timings);
      expect(hostTimings).toHaveLength(5);
      for (let i = 1; i < hostTimings.length; i++) {
        expect(hostTimings[i]).toBeGreaterThanOrEqual(hostTimings[i - 1]);
      }
      expect(hostTimings[hostTimings.length - 1]).toBe(hostRow.finish_time_ms);

      const guestRow = byDevice.get("dev-guest");
      expect(guestRow.finished).toBe(0);
      expect(guestRow.problems_correct).toBe(2);
      const guestTimings = JSON.parse(guestRow.problem_timings);
      expect(guestTimings).toHaveLength(2);
      expect(guestTimings[1]).toBeGreaterThanOrEqual(guestTimings[0]);

      // Rematch clears per-race timings on every seat.
      await room.handleRematch(host);
      expect(room.state.players[0].problemTimings).toEqual([]);
    });
  });

  it("captures timings for answers graded through reconnect catch-up batches", async () => {
    const host = makeConn("host");
    const guest = makeConn("guest");
    const roomName = "timings-catchup-" + crypto.randomUUID();

    await withRoom(env.RaceRoom, roomName, [host, guest], async (room) => {
      await join(room, host, "Host", "dev-host");
      await join(room, guest, "Guest", "dev-guest");
      await room.handleSetConfig(host, { type: "set-config", difficulty: "easy", raceLength: 5 });
      await room.handleStartRace(host);
      await runCountdown(room);
      room.state.raceStartedAt = Date.now() - 8000;

      // Guest quits at 0 solved -> NULL problem_timings in D1.
      await room.handleQuit(guest);

      // Host answers problem 0 live, then catches up problems 1..4 in one batch.
      await room.handleAnswer(host, { type: "answer", value: String(room.state.problemSequence[0].answer) });
      const entries = [];
      for (let i = 1; i < 5; i++) {
        entries.push({ index: i, value: String(room.state.problemSequence[i].answer) });
      }
      await room.handleCatchUp(host, {
        type: "catch-up", batchId: 1, raceStartedAt: room.state.raceStartedAt, entries,
      });

      expect(room.state.state).toBe("finished");
      const { results } = await env.DB.prepare(
        "SELECT device_id, finished, finish_time_ms, problem_timings FROM race_results WHERE room_id = ?"
      ).bind(room.state.id).all();
      const byDevice = new Map(results.map((r) => [r.device_id, r]));

      const hostTimings = JSON.parse(byDevice.get("dev-host").problem_timings);
      expect(hostTimings).toHaveLength(5);
      expect(hostTimings[4]).toBe(byDevice.get("dev-host").finish_time_ms);
      expect(byDevice.get("dev-guest").problem_timings).toBeNull();
    });
  });
});

describe("PublicRaceRoom — per-answer problem_timings capture", () => {
  it("persists human problem_timings in Quick Match", async () => {
    const p1 = makeConn("p1");
    const roomName = "e-timings-" + crypto.randomUUID();

    await withRoom(env.PublicRaceRoom, roomName, [p1], async (room) => {
      await join(room, p1, "QuickRacer", "dev-qm", { difficulty: "easy" });
      room.state.autoStartDeadline = Date.now() - 1;
      await room.onAlarm();
      await runCountdown(room);
      expect(room.state.state).toBe("racing");

      // Backdate past the 500ms/problem captcha threshold so the row writes directly.
      room.state.raceStartedAt = Date.now() - 12_000;
      for (let i = 0; i < room.state.raceLength; i++) {
        await room.handleAnswer(p1, { type: "answer", value: String(room.state.problemSequence[i].answer) });
      }
      // Wait for PublicRaceRoom's fire-and-forget persistResults to settle.
      await room.flushRaceResults();

      const row = await env.DB.prepare(
        "SELECT finished, finish_time_ms, problems_correct, problem_timings FROM race_results WHERE room_id = ? AND device_id = ?"
      ).bind(room.state.id, "dev-qm").first();
      expect(row).toBeTruthy();
      expect(row.finished).toBe(1);
      const timings = JSON.parse(row.problem_timings);
      expect(timings).toHaveLength(row.problems_correct);
      expect(timings[timings.length - 1]).toBe(row.finish_time_ms);
    });
  });
});
