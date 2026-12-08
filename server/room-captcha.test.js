// Active-verification (Cloudflare Turnstile) flow, end to end against the real
// room DO and D1: the trigger at finish (including >=5000ms up to 6500ms),
// held rows, siteverify pass/fail, unconfigured fail-closed, single-use,
// timeout path, cross-player isolation, wire hygiene, and the quickmatch variant.
//
// Harness mirrors server/room-config.test.js: fake connections, handlers
// called directly, real D1 via cloudflare:test, outbound siteverify stubbed.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { env, runInDurableObject } from "cloudflare:test";

import { TURNSTILE_VERIFY_URL, TURNSTILE_ACTION } from "./captcha.js";
import { CAPTCHA_TIMEOUT_MS } from "../worker/plausibility.js";

let turnstileVerdict = { success: true };
let siteverifyCalls = [];

function makeConn(label) {
  return {
    label,
    id: "sock-" + crypto.randomUUID(),
    sent: [],
    // A socket the Worker let through carrying a pass (see onConnect).
    state: { hasAdmissionPass: true, remoteIp: "203.0.113.9" },
    send(s) { this.sent.push(JSON.parse(s)); },
    setState(s) { this.state = s; },
    lastOf(type) { return [...this.sent].reverse().find((m) => m.type === type) ?? null; },
    errors() { return this.sent.filter((m) => m.type === "error"); },
  };
}

/**
 * What `getConnections()` actually hands back under `hibernate: true`: a plain
 * `[Symbol.iterator]`/`next` object (partyserver's HibernatingConnectionIterator),
 * which — unlike an array or a generator — carries none of Iterator.prototype's
 * helpers. Stubbing an array here is what let array-only code pass in CI and
 * throw in production.
 */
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

async function withRoom(conns, fn) {
  const stub = env.RaceRoom.get(env.RaceRoom.idFromName("cap-" + crypto.randomUUID()));
  return runInDurableObject(stub, async (room) => {
    if (!room.state) await room.onStart();
    room.getConnections = () => connectionIterator(conns);
    room.broadcast = (s) => { for (const c of conns) c.send(s); };
    return fn(room);
  });
}

async function join(room, conn, handle, deviceId = crypto.randomUUID()) {
  const playerId = crypto.randomUUID();
  await room.handleHello(conn, { type: "hello", playerId, handle, deviceId });
  return playerId;
}

async function runCountdown(room) {
  for (let i = 0; i < 8 && room.state.state === "countdown"; i++) {
    room.state.countdownAt = Date.now() - 1;
    await room.onAlarm();
  }
}

async function answerCorrectly(room, conn) {
  const player = room.playerFor(conn);
  const problem = room.state.problemSequence[player.score];
  await room.handleAnswer(conn, { type: "answer", value: String(problem.answer) });
}

/** Answer every problem correctly for the given connections. */
async function raceToFinish(room, conns) {
  const len = room.state.raceLength;
  for (let i = 0; i < len; i++) {
    for (const conn of conns) await answerCorrectly(room, conn);
  }
}

/**
 * One race where `fast` finishes in the captcha-trigger zone (~350 ms/problem,
 * above the 200 ms impossibly_fast floor) and everyone else finishes at a
 * human pace (~800 ms/problem, no trigger). Leaves the room in 'finished'
 * with a pending challenge for `fast`.
 */
async function raceWithOneTrigger(room, fast, others, starter = fast.conn, fastElapsedMs = 3500) {
  await room.handleStartRace(starter);
  await runCountdown(room);
  // Slow players first, against a backdated clock that gives them ~800ms/problem.
  room.state.raceStartedAt = Date.now() - 8000;
  await raceToFinish(room, others);
  // Then the fast player against a fresh backdate.
  room.state.raceStartedAt = Date.now() - fastElapsedMs;
  await raceToFinish(room, [fast.conn]);
  expect(room.state.state).toBe("finished");
}

/**
 * The ordering the per-racer re-anchor made normal: the fast racer finishes
 * first and is challenged while a straggler is still going, so the challenge
 * settles *before* the race ends and finishRace() runs afterwards. Returns a
 * function that finishes the straggler at a human pace.
 */
async function raceFastFirst(room, fast, slow, starter) {
  await room.handleStartRace(starter);
  await runCountdown(room);
  room.state.raceStartedAt = Date.now() - 3500;
  await raceToFinish(room, [fast]);
  expect(room.state.state).toBe("racing");
  return async () => {
    room.state.raceStartedAt = Date.now() - 30000;
    await raceToFinish(room, [slow]);
    expect(room.state.state).toBe("finished");
  };
}

function challengeFor(room, conn) {
  const player = room.playerFor(conn);
  if (!player) return null;
  return room.state.captchaChallenges?.[player.id] ?? null;
}

async function rowsForRoom(room) {
  const res = await env.DB.prepare(
    "SELECT * FROM race_results WHERE room_id = ? ORDER BY device_id"
  ).bind(room.state.id).all();
  return res.results;
}

beforeEach(async () => {
  await env.DB.exec("DELETE FROM race_results");
  turnstileVerdict = { success: true };
  siteverifyCalls = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === TURNSTILE_VERIFY_URL) {
      const body = JSON.parse(init.body);
      siteverifyCalls.push(body);
      const responseBody = typeof turnstileVerdict === "function"
        ? turnstileVerdict(body)
        : { action: TURNSTILE_ACTION, cdata: body.idempotency_key, ...turnstileVerdict };
      return Response.json(responseBody);
    }
    throw new Error(`Unexpected outbound fetch in test: ${url}`);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("private room — the Turnstile trigger", () => {
  it("challenges only the superhuman-paced player with Turnstile offer and holds the row", async () => {
    const host = makeConn("host");
    const guest = makeConn("guest");
    await withRoom([host, guest], async (room) => {
      await join(room, host, "Host");
      await join(room, guest, "Guest");
      await raceWithOneTrigger(room, { conn: host }, [guest]);

      const hostChallenge = challengeFor(room, host);
      expect(hostChallenge).toBeTruthy();
      expect(challengeFor(room, guest)).toBeNull();

      // The challenged seat got the Turnstile offer (no arithmetic problems, no secrets).
      const msg = host.lastOf("captcha");
      expect(msg).toMatchObject({
        type: "captcha",
        provider: "turnstile",
        siteKey: env.TURNSTILE_SITE_KEY,
        challengeId: hostChallenge.id,
        action: TURNSTILE_ACTION,
      });
      expect(msg.remainingMs).toBeGreaterThan(CAPTCHA_TIMEOUT_MS - 5000);
      expect(msg.remainingMs).toBeLessThanOrEqual(CAPTCHA_TIMEOUT_MS);
      expect("problems" in msg).toBe(false);
      expect(JSON.stringify(msg)).not.toContain(env.TURNSTILE_SECRET_KEY);
      expect(guest.lastOf("captcha")).toBeNull();

      // The clean player's row is already in; the held row is not.
      const rows = await rowsForRoom(room);
      expect(rows).toHaveLength(1);
      expect(rows[0].finished).toBe(1);
      expect(rows[0].suspect).toBe(0);
    });
  });

  it("closes the old >=5000ms bypass by challenging a 5000ms (120 PPM) finish", async () => {
    const host = makeConn("host");
    const guest = makeConn("guest");
    await withRoom([host, guest], async (room) => {
      await join(room, host, "Host", "dev-host");
      await join(room, guest, "Guest", "dev-guest");
      await raceWithOneTrigger(room, { conn: host }, [guest], host, 5000);

      expect(challengeFor(room, host)).toBeTruthy();
      expect(host.lastOf("captcha")?.provider).toBe("turnstile");
      expect(challengeFor(room, guest)).toBeNull();
    });
  });

  it("does not challenge a normal-paced race at all", async () => {
    const host = makeConn("host");
    const guest = makeConn("guest");
    await withRoom([host, guest], async (room) => {
      await join(room, host, "Host");
      await join(room, guest, "Guest");
      await room.handleStartRace(host);
      await runCountdown(room);
      room.state.raceStartedAt = Date.now() - 8000;
      await raceToFinish(room, [host, guest]);

      expect(room.state.captchaChallenges).toEqual({});
      expect(host.lastOf("captcha")).toBeNull();
      expect(guest.lastOf("captcha")).toBeNull();
      const rows = await rowsForRoom(room);
      expect(rows).toHaveLength(2);
      expect(rows.every((r) => r.suspect === 0)).toBe(true);
    });
  });

  it("never puts the challenge or Turnstile secret on the broadcast wire", async () => {
    const host = makeConn("host");
    const guest = makeConn("guest");
    await withRoom([host, guest], async (room) => {
      await join(room, host, "Host");
      await join(room, guest, "Guest");
      await raceWithOneTrigger(room, { conn: host }, [guest]);

      host.sent.length = 0;
      guest.sent.length = 0;
      room.broadcastState();

      for (const conn of [host, guest]) {
        const stateMsg = conn.lastOf("state");
        expect(stateMsg).toBeTruthy();
        expect("captchaChallenges" in stateMsg.state).toBe(false);
        expect(JSON.stringify(stateMsg)).not.toContain("captchaChallenges");
        expect(JSON.stringify(stateMsg)).not.toContain(env.TURNSTILE_SECRET_KEY);
      }
    });
  });

  it("fails closed as captcha_unconfigured when Turnstile keys are missing", async () => {
    const host = makeConn("host");
    const guest = makeConn("guest");
    await withRoom([host, guest], async (room) => {
      room.env = { ...room.env, TURNSTILE_SITE_KEY: "", TURNSTILE_SECRET_KEY: "" };
      await join(room, host, "Host", "dev-host");
      await join(room, guest, "Guest", "dev-guest");
      await raceWithOneTrigger(room, { conn: host }, [guest]);

      expect(challengeFor(room, host)).toBeNull();
      expect(host.lastOf("captcha")).toBeNull();
      expect(host.lastOf("captcha-result")).toEqual({
        type: "captcha-result", verified: false, reason: "captcha_unconfigured",
      });

      const rows = await rowsForRoom(room);
      expect(rows).toHaveLength(2);
      const hostRow = rows.find((r) => r.device_id === "dev-host");
      expect(hostRow.suspect).toBe(1);
      expect(hostRow.suspect_reason).toBe("captcha_unconfigured");
    });
  });
});

describe("private room — the challenge belongs to the racer, not the race", () => {
  it("challenges a fast racer at their own finish, while the race is still running", async () => {
    const fast = makeConn("fast");
    const slow = makeConn("slow");
    await withRoom([fast, slow], async (room) => {
      await join(room, fast, "Fast");
      await join(room, slow, "Slow");
      await room.handleStartRace(fast);
      await runCountdown(room);

      room.state.raceStartedAt = Date.now() - 3500;
      await raceToFinish(room, [fast]);

      expect(room.state.state).toBe("racing");
      const challenge = challengeFor(room, fast);
      expect(challenge).toBeTruthy();
      expect(fast.lastOf("captcha")?.provider).toBe("turnstile");
      expect(slow.lastOf("captcha")).toBeNull();

      const deadline = challenge.deadline;
      room.state.raceStartedAt = Date.now() - 40000;
      await raceToFinish(room, [slow]);

      expect(room.state.state).toBe("finished");
      expect(challengeFor(room, fast).deadline).toBe(deadline);
      expect(challengeFor(room, slow)).toBeNull();
    });
  });

  it("a host rematch does not settle another racer's verification", async () => {
    const host = makeConn("host");
    const guest = makeConn("guest");
    await withRoom([host, guest], async (room) => {
      await join(room, host, "Host", "dev-host");
      await join(room, guest, "Guest", "dev-guest");
      await raceWithOneTrigger(room, { conn: guest }, [host], host);

      expect(challengeFor(room, guest)).toBeTruthy();
      guest.sent.length = 0;

      await room.handleRematch(host);

      expect(room.state.state).toBe("lobby");
      expect(challengeFor(room, guest)).toBeTruthy();
      expect(guest.lastOf("captcha-result")).toBeNull();
      const afterRematch = await rowsForRoom(room);
      expect(afterRematch.map((r) => r.device_id)).toEqual(["dev-host"]);

      await room.handleCaptchaToken(guest, { type: "captcha-token", token: "valid-token" });

      expect(guest.lastOf("captcha-result")).toMatchObject({ verified: true });
      const rows = await rowsForRoom(room);
      const guestRow = rows.find((r) => r.device_id === "dev-guest");
      expect(guestRow.suspect).toBe(0);
      expect(guestRow.finished).toBe(1);
    });
  });

  it("re-offers a pending Turnstile challenge to a reloaded tab after the room has reset", async () => {
    const host = makeConn("host");
    const guest = makeConn("guest");
    const conns = [host, guest];
    await withRoom(conns, async (room) => {
      await join(room, host, "Host", "dev-host");
      await join(room, guest, "Guest", "dev-guest");
      await raceWithOneTrigger(room, { conn: guest }, [host], host);

      const challenge = challengeFor(room, guest);
      const guestRacerId = room.playerFor(guest).racerId;
      await room.handleRematch(host);
      expect(room.state.state).toBe("lobby");

      const guest2 = makeConn("guest-2");
      conns.push(guest2);
      await room.handleHello(guest2, { type: "hello", playerId: guestRacerId, handle: "Guest" });

      const msg = guest2.lastOf("captcha");
      expect(msg).toMatchObject({
        type: "captcha",
        provider: "turnstile",
        siteKey: env.TURNSTILE_SITE_KEY,
        challengeId: challenge.id,
        action: TURNSTILE_ACTION,
      });
      expect(msg.remainingMs).toBeGreaterThan(0);
    });
  });
});

describe("private room — one row per racer per race, whenever the challenge settles", () => {
  it("passing while a straggler is still racing does not write a second row", async () => {
    const fast = makeConn("fast");
    const slow = makeConn("slow");
    await withRoom([fast, slow], async (room) => {
      await join(room, fast, "Fast", "dev-fast");
      await join(room, slow, "Slow", "dev-slow");
      const finishStraggler = await raceFastFirst(room, fast, slow, fast);

      await room.handleCaptchaToken(fast, { type: "captcha-token", token: "valid-token" });
      expect(await rowsForRoom(room)).toHaveLength(1);

      await finishStraggler();

      const rows = await rowsForRoom(room);
      expect(rows.filter((r) => r.device_id === "dev-fast")).toHaveLength(1);
      expect(rows.filter((r) => r.device_id === "dev-slow")).toHaveLength(1);
      expect(rows.find((r) => r.device_id === "dev-fast").suspect).toBe(0);
    });
  });

  it("ignoring the challenge cannot be undone by the race ending later", async () => {
    const fast = makeConn("fast");
    const slow = makeConn("slow");
    await withRoom([fast, slow], async (room) => {
      await join(room, fast, "Fast", "dev-fast");
      await join(room, slow, "Slow", "dev-slow");
      const finishStraggler = await raceFastFirst(room, fast, slow, fast);

      challengeFor(room, fast).deadline = Date.now() - 1;
      await room.onAlarm();
      expect(room.state.state).toBe("racing");

      await finishStraggler();

      const mine = (await rowsForRoom(room)).filter((r) => r.device_id === "dev-fast");
      expect(mine).toHaveLength(1);
      expect(mine[0].suspect).toBe(1);
      expect(mine[0].suspect_reason).toBe("captcha_timeout");
    });
  });

  it("a failed Turnstile verification mid-race is not overwritten by a clean row at race end", async () => {
    const fast = makeConn("fast");
    const slow = makeConn("slow");
    await withRoom([fast, slow], async (room) => {
      await join(room, fast, "Fast", "dev-fast");
      await join(room, slow, "Slow", "dev-slow");
      const finishStraggler = await raceFastFirst(room, fast, slow, fast);

      turnstileVerdict = { success: false, "error-codes": ["invalid-input-response"] };
      await room.handleCaptchaToken(fast, { type: "captcha-token", token: "bad-token" });

      await finishStraggler();

      const mine = (await rowsForRoom(room)).filter((r) => r.device_id === "dev-fast");
      expect(mine).toHaveLength(1);
      expect(mine[0].suspect).toBe(1);
      expect(mine[0].suspect_reason).toBe("captcha_failed");
    });
  });

  it("a later race persists normally once the held row is behind it", async () => {
    const fast = makeConn("fast");
    const slow = makeConn("slow");
    await withRoom([fast, slow], async (room) => {
      await join(room, fast, "Fast", "dev-fast");
      await join(room, slow, "Slow", "dev-slow");
      const finishStraggler = await raceFastFirst(room, fast, slow, fast);
      await room.handleCaptchaToken(fast, { type: "captcha-token", token: "valid-token" });
      await finishStraggler();

      await room.handleRematch(fast);
      await room.handleStartRace(fast);
      await runCountdown(room);
      room.state.raceStartedAt = Date.now() - 30000;
      await raceToFinish(room, [fast, slow]);

      const rows = await rowsForRoom(room);
      expect(rows.filter((r) => r.device_id === "dev-fast")).toHaveLength(2);
      expect(rows.filter((r) => r.device_id === "dev-slow")).toHaveLength(2);
    });
  });
});

describe("private room — a superseded challenge", () => {
  it("records captcha_superseded and reissues a fresh Turnstile challenge on a full budget", async () => {
    const fast = makeConn("fast");
    const slow = makeConn("slow");
    await withRoom([fast, slow], async (room) => {
      await join(room, fast, "Fast", "dev-fast");
      await join(room, slow, "Slow", "dev-slow");
      const finishStraggler = await raceFastFirst(room, fast, slow, fast);

      const settles = [];
      const origResolve = room.resolveCaptchaChallenge.bind(room);
      room.resolveCaptchaChallenge = (...args) => {
        const p = origResolve(...args);
        settles.push(p);
        return p;
      };

      const first = challengeFor(room, fast);
      expect(first).toBeTruthy();
      await finishStraggler();

      // Second race, fast again: the pending challenge is superseded.
      await room.handleRematch(fast);
      await room.handleStartRace(fast);
      await runCountdown(room);
      room.state.raceStartedAt = Date.now() - 3500;
      await raceToFinish(room, [fast]);
      await Promise.allSettled(settles);

      const firstRaceRows = (await rowsForRoom(room)).filter((r) => r.device_id === "dev-fast");
      expect(firstRaceRows).toHaveLength(1);
      expect(firstRaceRows[0].suspect).toBe(1);
      expect(firstRaceRows[0].suspect_reason).toBe("captcha_superseded");
      expect(fast.sent.filter((m) => m.type === "captcha-result"))
        .toContainEqual({ type: "captcha-result", verified: false, reason: "captcha_superseded" });

      const second = challengeFor(room, fast);
      expect(second).toBeTruthy();
      expect(second.id).not.toBe(first.id);
      const budgetLeft = second.deadline - Date.now();
      expect(budgetLeft).toBeGreaterThan(CAPTCHA_TIMEOUT_MS - 5000);
      expect(budgetLeft).toBeLessThanOrEqual(CAPTCHA_TIMEOUT_MS);

      await room.handleCaptchaToken(fast, { type: "captcha-token", token: "valid-token-2" });
      expect(fast.lastOf("captcha-result")).toMatchObject({ verified: true });
      expect(challengeFor(room, fast)).toBeNull();

      const mine = (await rowsForRoom(room)).filter((r) => r.device_id === "dev-fast");
      expect(mine).toHaveLength(2);
      expect(mine.filter((r) => r.suspect === 0)).toHaveLength(1);
    });
  });
});

describe("private room — Turnstile verification and consequences", () => {
  it("passing siteverify records the held row as clean and is single-use afterwards", async () => {
    const host = makeConn("host");
    const guest = makeConn("guest");
    await withRoom([host, guest], async (room) => {
      await join(room, host, "Host");
      await join(room, guest, "Guest");
      await raceWithOneTrigger(room, { conn: host }, [guest]);

      const challenge = challengeFor(room, host);
      await room.handleCaptchaToken(host, { type: "captcha-token", token: "ts-valid-1" });

      expect(siteverifyCalls).toHaveLength(1);
      expect(siteverifyCalls[0]).toEqual({
        secret: env.TURNSTILE_SECRET_KEY,
        response: "ts-valid-1",
        remoteip: "203.0.113.9",
        idempotency_key: challenge.id,
      });

      const result = host.lastOf("captcha-result");
      expect(result).toEqual({ type: "captcha-result", verified: true });
      expect(challengeFor(room, host)).toBeNull();

      const rows = await rowsForRoom(room);
      expect(rows).toHaveLength(2);
      const hostRow = rows.find((r) => r.finish_time_ms < 4000);
      expect(hostRow).toBeTruthy();
      expect(hostRow.finished).toBe(1);
      expect(hostRow.suspect).toBe(0);

      // Single-use: further captcha-token frames are silently ignored, no extra fetch or row.
      await room.handleCaptchaToken(host, { type: "captcha-token", token: "ts-valid-2" });
      await room.handleCaptchaToken(guest, { type: "captcha-token", token: "ts-valid-2" });
      expect(siteverifyCalls).toHaveLength(1);
      expect((await rowsForRoom(room))).toHaveLength(2);
    });
  });

  it("passing on a finish under the passive floor says the race will not count", async () => {
    const host = makeConn("host");
    const guest = makeConn("guest");
    await withRoom([host, guest], async (room) => {
      await join(room, host, "Host");
      await join(room, guest, "Guest");
      await room.handleStartRace(host);
      await runCountdown(room);
      room.state.raceStartedAt = Date.now() - 8000;
      await raceToFinish(room, [guest]);
      // ~100 ms/problem: inside the trigger zone and under the 200ms passive floor.
      room.state.raceStartedAt = Date.now() - 1000;
      await raceToFinish(room, [host]);

      await room.handleCaptchaToken(host, { type: "captcha-token", token: "ts-valid" });

      expect(host.lastOf("captcha-result")).toEqual({
        type: "captcha-result", verified: true, counts: false, reason: "impossibly_fast",
      });
      const hostRow = (await rowsForRoom(room)).find((r) => r.finish_time_ms < 4000);
      expect(hostRow.suspect).toBe(1);
      expect(hostRow.suspect_reason).toBe("impossibly_fast");
    });
  });

  it("a rejected Turnstile token records the race unverified (suspect, captcha_failed)", async () => {
    const host = makeConn("host");
    const guest = makeConn("guest");
    await withRoom([host, guest], async (room) => {
      await join(room, host, "Host");
      await join(room, guest, "Guest");
      await raceWithOneTrigger(room, { conn: host }, [guest]);

      turnstileVerdict = { success: false, "error-codes": ["timeout-or-duplicate"] };
      await room.handleCaptchaToken(host, { type: "captcha-token", token: "ts-bad" });

      const result = host.lastOf("captcha-result");
      expect(result).toMatchObject({ type: "captcha-result", verified: false, reason: "captcha_failed" });
      expect(challengeFor(room, host)).toBeNull();

      const rows = await rowsForRoom(room);
      expect(rows).toHaveLength(2);
      const held = rows.find((r) => r.suspect === 1);
      expect(held).toBeTruthy();
      expect(held.suspect_reason).toBe("captcha_failed");
      expect(held.finished).toBe(1);
      expect(held.finish_time_ms).toBeGreaterThan(0);
    });
  });

  it("letting the deadline pass records captcha_timeout via the alarm", async () => {
    const host = makeConn("host");
    const guest = makeConn("guest");
    await withRoom([host, guest], async (room) => {
      await join(room, host, "Host");
      await join(room, guest, "Guest");
      await raceWithOneTrigger(room, { conn: host }, [guest]);

      const challenge = challengeFor(room, host);
      challenge.deadline = Date.now() - 1;
      await room.onAlarm();

      const result = host.lastOf("captcha-result");
      expect(result).toMatchObject({ type: "captcha-result", verified: false, reason: "captcha_timeout" });
      expect(challengeFor(room, host)).toBeNull();

      const rows = await rowsForRoom(room);
      const held = rows.find((r) => r.suspect === 1);
      expect(held).toBeTruthy();
      expect(held.suspect_reason).toBe("captcha_timeout");
    });
  });

  it("a mid-challenge disconnect leaves the verdict to the challenge's own deadline", async () => {
    const host = makeConn("host");
    const guest = makeConn("guest");
    await withRoom([host, guest], async (room) => {
      await join(room, host, "Host");
      await join(room, guest, "Guest");
      await raceWithOneTrigger(room, { conn: host }, [guest]);
      const pid = room.playerFor(host).id;
      expect(room.state.captchaChallenges[pid]).toBeTruthy();

      await room.removePlayer(pid);
      expect(room.state.captchaChallenges[pid]).toBeTruthy();
      expect(await rowsForRoom(room)).toHaveLength(1);

      room.state.captchaChallenges[pid].deadline = Date.now() - 1;
      await room.onAlarm();

      expect(room.state.captchaChallenges[pid]).toBeUndefined();
      const held = (await rowsForRoom(room)).find((r) => r.suspect === 1);
      expect(held.suspect_reason).toBe("captcha_timeout");
    });
  });

  it("another player cannot verify, consume, or probe the challenge", async () => {
    const host = makeConn("host");
    const guest = makeConn("guest");
    await withRoom([host, guest], async (room) => {
      await join(room, host, "Host");
      await join(room, guest, "Guest");
      await raceWithOneTrigger(room, { conn: host }, [guest]);

      await room.handleCaptchaToken(guest, { type: "captcha-token", token: "ts-valid" });
      expect(challengeFor(room, host)).toBeTruthy();
      expect(guest.lastOf("captcha-result")).toBeNull();
      expect(guest.errors()).toEqual([]);
      expect(siteverifyCalls).toHaveLength(0);

      const stranger = makeConn("stranger");
      await join(room, stranger, "Zed");
      await room.handleCaptchaToken(stranger, { type: "captcha-token", token: "ts-valid" });
      expect(challengeFor(room, host)).toBeTruthy();
      expect(stranger.lastOf("captcha-result")).toBeNull();
      expect(siteverifyCalls).toHaveLength(0);
    });
  });

  it("reconnect re-offers the Turnstile challenge with remaining budget", async () => {
    const host = makeConn("host");
    const guest = makeConn("guest");
    const conns = [host, guest];
    await withRoom(conns, async (room) => {
      await join(room, host, "Host");
      await join(room, guest, "Guest");
      await raceWithOneTrigger(room, { conn: host }, [guest]);

      const challenge = challengeFor(room, host);
      host.sent.length = 0;
      const host2 = makeConn("host-2");
      conns.push(host2);
      const hostRacerId = room.playerFor(host).racerId;
      challenge.deadline = Date.now() + 2000;
      await room.handleHello(host2, { type: "hello", playerId: hostRacerId, handle: "Host" });

      const msg = host2.lastOf("captcha");
      expect(msg).toMatchObject({
        type: "captcha",
        provider: "turnstile",
        siteKey: env.TURNSTILE_SITE_KEY,
        challengeId: challenge.id,
        action: TURNSTILE_ACTION,
      });
      expect(msg.remainingMs).toBeGreaterThan(0);
      expect(msg.remainingMs).toBeLessThanOrEqual(2000);
    });
  });
});

describe("public quickmatch room", () => {
  it("challenges a superhuman-paced human with Turnstile and holds the row", async () => {
    const conns = [makeConn("a")];
    const stub = env.PublicRaceRoom.get(env.PublicRaceRoom.idFromName("m-cap-" + crypto.randomUUID()));
    await runInDurableObject(stub, async (room) => {
      if (!room.state) await room.onStart();
      room.getConnections = () => connectionIterator(conns);
      room.broadcast = (s) => { for (const c of conns) c.send(s); };

      await room.handleHello(conns[0], {
        type: "hello", playerId: crypto.randomUUID(), handle: "Solo", difficulty: "medium",
        deviceId: crypto.randomUUID(),
      });
      expect(room.state.players.filter((p) => !p.isBot)).toHaveLength(1);

      room.state.autoStartDeadline = Date.now() - 1;
      await room.onAlarm();
      for (let i = 0; i < 8 && room.state.state === "countdown"; i++) {
        room.state.countdownAt = Date.now() - 1;
        await room.onAlarm();
      }
      expect(room.state.state).toBe("racing");
      room.state.raceStartedAt = Date.now() - 3500;
      const len = room.state.raceLength;
      for (let i = 0; i < len; i++) {
        const player = room.playerFor(conns[0]);
        await room.handleAnswer(conns[0], { type: "answer", value: String(room.state.problemSequence[player.score].answer) });
      }
      expect(room.state.state).toBe("finished");

      const player = room.playerFor(conns[0]);
      const challenge = room.state.captchaChallenges?.[player.id];
      expect(challenge).toBeTruthy();
      const msg = conns[0].lastOf("captcha");
      expect(msg).toMatchObject({
        type: "captcha",
        provider: "turnstile",
        siteKey: env.TURNSTILE_SITE_KEY,
        challengeId: challenge.id,
      });

      // Bots must not be challenged and the row stays held.
      expect(Object.keys(room.state.captchaChallenges)).toEqual([player.id]);
      expect(await rowsForRoom(room)).toHaveLength(0);

      await room.handleCaptchaToken(conns[0], { type: "captcha-token", token: "ts-valid-qm" });
      const rows = await rowsForRoom(room);
      expect(rows).toHaveLength(1);
      expect(rows[0].suspect).toBe(0);
    });
  });
});
