// End-to-end Cloudflare Turnstile active verification over a real WebSocket.
//
// Drives the product path a browser drives: POST /api/rooms, a WebSocket
// upgrade through the Worker's partyserver route, the same JSON wire messages
// public/src/room-client.js sends, outbound Turnstile siteverify (stubbed at
// globalThis.fetch), then GET /api/recent-finishes and persisted D1 rows.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { env, SELF, runInDurableObject } from "cloudflare:test";
import { handleRecentFinishes } from "../worker/routes/recent-finishes.js";
import { TURNSTILE_VERIFY_URL, TURNSTILE_ACTION } from "./captcha.js";
import { CAPTCHA_TIMEOUT_MS } from "../worker/plausibility.js";

const TRANSCRIPT = [];
const log = (line = "") => TRANSCRIPT.push(line);
const admissionPasses = new Map();
let turnstileOutcome = { success: true };

function tick(ms = 5) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** A browser-equivalent client: real socket, real JSON wire messages. */
async function connect(roomId, label) {
  const admission = encodeURIComponent(admissionPasses.get(roomId));
  const res = await SELF.fetch(`https://e2e.test/parties/race-room/${roomId}?admission=${admission}`, {
    headers: { Upgrade: "websocket" },
  });
  expect(res.status).toBe(101);
  const ws = res.webSocket;
  const inbox = [];
  ws.addEventListener("message", (e) => inbox.push(JSON.parse(e.data)));
  ws.accept();

  let cursor = 0;

  return {
    label,
    inbox,
    playerId: null,
    send(msg) { ws.send(JSON.stringify(msg)); },
    async hello(racerId, handle, deviceId) {
      this.send({ type: "hello", playerId: racerId, handle, deviceId });
      this.playerId = (await this.wait("hello-ack")).playerId;
      return this.playerId;
    },
    close() { try { ws.close(); } catch { /* already gone */ } },
    async wait(type, timeoutMs = 4000) {
      return this.until((m) => m.type === type, timeoutMs, `'${type}'`);
    },
    async until(pred, timeoutMs = 4000, what = "match") {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        for (let i = cursor; i < inbox.length; i++) {
          if (!pred(inbox[i])) continue;
          cursor = i + 1;
          return inbox[i];
        }
        await tick();
      }
      throw new Error(`${label}: no ${what} within ${timeoutMs}ms; saw ` +
        JSON.stringify(inbox.map((m) => m.type)));
    },
    none(type) { return inbox.filter((m) => m.type === type).length === 0; },
  };
}

const roomStub = (roomId) => env.RaceRoom.get(env.RaceRoom.idFromName(roomId));
const inRoom = (roomId, fn) => runInDurableObject(roomStub(roomId), fn);

async function createRoom() {
  const res = await SELF.fetch("https://e2e.test/api/rooms", { method: "POST" });
  const { roomId, admissionPass } = await res.json();
  admissionPasses.set(roomId, admissionPass);
  return roomId;
}

async function fastForwardCountdown(roomId) {
  for (let i = 0; i < 8; i++) {
    const done = await inRoom(roomId, async (room) => {
      if (room.state.state !== "countdown") return true;
      room.state.countdownAt = Date.now() - 1;
      await room.onAlarm();
      return room.state.state !== "countdown";
    });
    if (done) break;
  }
}

const setPace = (roomId, msPerProblem, len = 10) =>
  inRoom(roomId, (room) => { room.state.raceStartedAt = Date.now() - msPerProblem * len; });

async function race(client, sequence) {
  for (let i = 0; i < sequence.length; i++) {
    client.send({ type: "answer", value: String(sequence[i].answer) });
    await client.until(
      (m) => m.type === "advance" && m.playerId === client.playerId && m.score === i + 1,
      4000, `advance to ${i + 1}`,
    );
  }
}

async function rowsFor(roomId) {
  const { results } = await env.DB.prepare(
    "SELECT device_id, finish_time_ms, problems_total, finished, suspect, suspect_reason" +
    "  FROM race_results WHERE room_id = ? ORDER BY finish_time_ms"
  ).bind(roomId).all();
  return results;
}

async function publicFeed() {
  const res = await handleRecentFinishes(new Request("https://e2e.test/api/recent-finishes"), env);
  expect(res.status).toBe(200);
  return (await res.json()).finishes;
}

async function raceWithFastFinisher(roomId, fast, slow, fastMsPerProblem = 350) {
  fast.send({ type: "start-race" });
  await fast.wait("countdown").catch(() => {});
  await fastForwardCountdown(roomId);
  const { sequence } = await fast.wait("race-start");
  await setPace(roomId, fastMsPerProblem);
  await race(fast, sequence);
  return async () => {
    await setPace(roomId, 3000);
    await race(slow, sequence);
    await slow.wait("finish");
  };
}

beforeEach(async () => {
  await env.DB.exec("DELETE FROM race_results");
  turnstileOutcome = { success: true };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === TURNSTILE_VERIFY_URL) {
      const body = JSON.parse(init.body);
      return Response.json({
        action: TURNSTILE_ACTION,
        cdata: body.idempotency_key,
        ...turnstileOutcome,
      });
    }
    throw new Error(`Unexpected outbound fetch in e2e test: ${url}`);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("active verification (Turnstile), end to end over a real socket", () => {
  it("challenges a superhuman finish (including 5000ms), and a valid Turnstile token counts normally", async () => {
    const roomId = await createRoom();
    log(`\n=== SCENARIO 1 — superhuman pace (5000ms / 120 PPM), Turnstile passed ===`);
    log(`POST /api/rooms -> ${roomId}`);

    const fast = await connect(roomId, "fast");
    const slow = await connect(roomId, "slow");
    await fast.hello(crypto.randomUUID(), "Speedy", "dev-fast-1");
    await slow.hello(crypto.randomUUID(), "Steady", "dev-slow-1");

    const finishStraggler = await raceWithFastFinisher(roomId, fast, slow, 500);

    const advance = [...fast.inbox].reverse().find((m) => m.type === "advance" && m.finishMs != null);
    log(`\nfast racer finished: ${advance.finishMs}ms for 10 problems ` +
        `(${Math.round(advance.finishMs / 10)} ms/problem, trigger is <=650)`);

    const offer = await fast.wait("captcha");
    log(`\n<- captcha  ${JSON.stringify(offer)}`);
    expect(offer).toMatchObject({
      type: "captcha",
      provider: "turnstile",
      siteKey: env.TURNSTILE_SITE_KEY,
      action: TURNSTILE_ACTION,
    });
    expect(offer.challengeId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(offer.remainingMs).toBeGreaterThan(CAPTCHA_TIMEOUT_MS - 5000);
    expect(offer.remainingMs).toBeLessThanOrEqual(CAPTCHA_TIMEOUT_MS);
    expect("problems" in offer).toBe(false);
    expect(slow.none("captcha")).toBe(true);

    fast.send({ type: "captcha-token", token: "turnstile-valid-token" });
    const verdict = await fast.wait("captcha-result");
    log(`<- captcha-result  ${JSON.stringify(verdict)}`);
    expect(verdict).toEqual({ type: "captcha-result", verified: true });

    await finishStraggler();
    await tick(30);

    const rows = await rowsFor(roomId);
    expect(rows).toHaveLength(2);
    const verified = rows.find((r) => r.device_id === "dev-fast-1");
    expect(verified.suspect).toBe(0);
    expect(verified.suspect_reason).toBe(null);

    const feed = await publicFeed();
    expect(feed).toHaveLength(2);
    const headline = Math.max(...feed.map((f) => f.ppm));
    const row = await env.DB.prepare(
      "SELECT problems_correct, finish_time_ms FROM race_results WHERE room_id = ? AND device_id = 'dev-fast-1'"
    ).bind(roomId).first();
    expect(headline).toBeCloseTo(row.problems_correct * 60000 / row.finish_time_ms, 6);
    expect(headline).toBeGreaterThan(Math.min(...feed.map((f) => f.ppm)));

    fast.close(); slow.close();
  });

  it("a rejected Turnstile token keeps the row out of the public feed", async () => {
    const roomId = await createRoom();
    log(`\n=== SCENARIO 2 — superhuman pace, Turnstile rejected ===`);

    const fast = await connect(roomId, "fast");
    const slow = await connect(roomId, "slow");
    await fast.hello(crypto.randomUUID(), "Bot", "dev-fast-2");
    await slow.hello(crypto.randomUUID(), "Steady", "dev-slow-2");

    const finishStraggler = await raceWithFastFinisher(roomId, fast, slow);
    await fast.wait("captcha");

    turnstileOutcome = { success: false, "error-codes": ["invalid-input-response"] };
    fast.send({ type: "captcha-token", token: "turnstile-bad-token" });
    const verdict = await fast.wait("captcha-result");
    expect(verdict).toEqual({ type: "captcha-result", verified: false, reason: "captcha_failed" });

    await finishStraggler();
    await tick(30);

    const rows = await rowsFor(roomId);
    expect(rows).toHaveLength(2);
    const flagged = rows.find((r) => r.device_id === "dev-fast-2");
    expect(flagged.suspect).toBe(1);
    expect(flagged.suspect_reason).toBe("captcha_failed");

    const feed = await publicFeed();
    expect(feed).toHaveLength(1);
    expect(feed[0].ppm).toBeLessThan(25);

    fast.close(); slow.close();
  });

  it("ignoring the challenge times out, and the race end cannot launder it clean", async () => {
    const roomId = await createRoom();
    log(`\n=== SCENARIO 3 — superhuman pace, challenge ignored ===`);

    const fast = await connect(roomId, "fast");
    const slow = await connect(roomId, "slow");
    await fast.hello(crypto.randomUUID(), "Ghost", "dev-fast-3");
    await slow.hello(crypto.randomUUID(), "Steady", "dev-slow-3");

    const finishStraggler = await raceWithFastFinisher(roomId, fast, slow);
    await fast.wait("captcha");

    await inRoom(roomId, async (room) => {
      for (const ch of Object.values(room.state.captchaChallenges)) ch.deadline = Date.now() - 1;
      await room.onAlarm();
    });
    const verdict = await fast.wait("captcha-result");
    expect(verdict).toEqual({ type: "captcha-result", verified: false, reason: "captcha_timeout" });

    await finishStraggler();
    await tick(30);

    const rows = await rowsFor(roomId);
    expect(rows).toHaveLength(2);
    const flagged = rows.filter((r) => r.device_id === "dev-fast-3");
    expect(flagged).toHaveLength(1);
    expect(flagged[0].suspect).toBe(1);
    expect(flagged[0].suspect_reason).toBe("captcha_timeout");

    const feed = await publicFeed();
    expect(feed).toHaveLength(1);

    fast.close(); slow.close();
  });

  it("re-offers a pending Turnstile challenge to a reloaded tab with remaining budget", async () => {
    const roomId = await createRoom();
    log(`\n=== SCENARIO 4 — tab reloaded mid-challenge ===`);

    const racerId = crypto.randomUUID();
    const fast = await connect(roomId, "fast");
    const slow = await connect(roomId, "slow");
    await fast.hello(racerId, "Reloader", "dev-fast-4");
    await slow.hello(crypto.randomUUID(), "Steady", "dev-slow-4");

    await raceWithFastFinisher(roomId, fast, slow);
    const offer = await fast.wait("captcha");

    fast.close();
    await tick(30);
    const reloaded = await connect(roomId, "reloaded");
    await reloaded.hello(racerId, "Reloader", "dev-fast-4");

    const reoffer = await reloaded.wait("captcha");
    expect(reoffer).toMatchObject({
      type: "captcha",
      provider: "turnstile",
      siteKey: env.TURNSTILE_SITE_KEY,
      challengeId: offer.challengeId,
      action: TURNSTILE_ACTION,
    });
    expect(reoffer.remainingMs).toBeLessThan(offer.remainingMs);

    reloaded.send({ type: "captcha-token", token: "turnstile-after-reload" });
    const verdict = await reloaded.wait("captcha-result");
    expect(verdict.verified).toBe(true);

    const rows = await rowsFor(roomId);
    expect(rows.find((r) => r.device_id === "dev-fast-4").suspect).toBe(0);

    reloaded.close(); slow.close();
  });

  it("a human-paced race is never interrupted", async () => {
    const roomId = await createRoom();
    log(`\n=== SCENARIO 5 — ordinary race, nobody is challenged ===`);

    const a = await connect(roomId, "a");
    const b = await connect(roomId, "b");
    await a.hello(crypto.randomUUID(), "Human", "dev-human-a");
    await b.hello(crypto.randomUUID(), "Alsohuman", "dev-human-b");

    a.send({ type: "start-race" });
    await fastForwardCountdown(roomId);
    const { sequence } = await a.wait("race-start");
    await setPace(roomId, 2400);
    await race(a, sequence);
    await race(b, sequence);
    await a.wait("finish");
    await tick(30);

    expect(a.none("captcha")).toBe(true);
    expect(b.none("captcha")).toBe(true);

    const rows = await rowsFor(roomId);
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.suspect === 0)).toBe(true);

    const feed = await publicFeed();
    expect(feed).toHaveLength(2);

    a.close(); b.close();
    log("");
    console.log(TRANSCRIPT.join("\n"));
  });
});
