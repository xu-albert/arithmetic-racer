import { describe, it, expect } from "vitest";
import { env } from "cloudflare:test";
import { handleMatchmakeJoin } from "./matchmake.js";
import { MAX_DEVICE_ID_LENGTH } from "../race-result-store.js";

function makeReq(body) {
  return new Request("http://test.local/api/matchmake/join", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("POST /api/matchmake/join", () => {
  it("returns 200 with roomId for a valid request", async () => {
    const res = await handleMatchmakeJoin(makeReq({ difficulty: "medium", device_id: "dev-a" }), env);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.roomId).toBeTruthy();
    expect(body.difficulty).toBe("medium");
    expect(body.mode).toBe("public");
  });

  it("rejects invalid difficulty with 400", async () => {
    const res = await handleMatchmakeJoin(makeReq({ difficulty: "extreme", device_id: "dev-a" }), env);
    expect(res.status).toBe(400);
  });

  it("rejects missing device_id with 400", async () => {
    const res = await handleMatchmakeJoin(makeReq({ difficulty: "medium" }), env);
    expect(res.status).toBe(400);
  });

  it("repeat joins for the same difficulty return the same roomId", async () => {
    const res1 = await handleMatchmakeJoin(makeReq({ difficulty: "medium", device_id: "dev-b" }), env);
    const body1 = await res1.json();
    const res2 = await handleMatchmakeJoin(makeReq({ difficulty: "medium", device_id: "dev-b" }), env);
    const body2 = await res2.json();
    expect(body2.roomId).toBe(body1.roomId);
  });

  it("switching difficulty between calls returns a fresh prefixed roomId, not the cached one", async () => {
    const res1 = await handleMatchmakeJoin(makeReq({ difficulty: "easy", device_id: "dev-c" }), env);
    const body1 = await res1.json();
    expect(body1.roomId).toMatch(/^e-/);
    const res2 = await handleMatchmakeJoin(makeReq({ difficulty: "medium", device_id: "dev-c" }), env);
    const body2 = await res2.json();
    expect(body2.roomId).toMatch(/^m-/);
    expect(body2.roomId).not.toBe(body1.roomId);
  });

  it("returns 429 with Retry-After when the limiter denies", async () => {
    const seen = [];
    const limited = {
      ...env,
      MATCHMAKING_LIMIT: { limit: async ({ key }) => (seen.push(key), { success: false }) },
    };
    const res = await handleMatchmakeJoin(makeReq({ difficulty: "easy", device_id: "dev-rl" }), limited);
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("60");
    expect((await res.json()).error).toBe("rate_limited");
    expect(seen).toEqual(["rl:dev-rl"]);
  });

  it("proceeds when the limiter allows", async () => {
    const allowed = { ...env, MATCHMAKING_LIMIT: { limit: async () => ({ success: true }) } };
    const res = await handleMatchmakeJoin(makeReq({ difficulty: "easy", device_id: "dev-ok" }), allowed);
    expect(res.status).toBe(200);
  });

  it("rejects device_id exceeding MAX_DEVICE_ID_LENGTH with 400 before rate limiting", async () => {
    const seen = [];
    const tracked = {
      ...env,
      MATCHMAKING_LIMIT: { limit: async ({ key }) => (seen.push(key), { success: true }) },
    };
    const over = "d".repeat(MAX_DEVICE_ID_LENGTH + 1);
    const res = await handleMatchmakeJoin(makeReq({ difficulty: "medium", device_id: over }), tracked);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("invalid_device_id");
    expect(seen).toEqual([]);

    const atLimit = "d".repeat(MAX_DEVICE_ID_LENGTH);
    const ok = await handleMatchmakeJoin(makeReq({ difficulty: "medium", device_id: atLimit }), tracked);
    expect(ok.status).toBe(200);
    expect(seen).toEqual([`rl:${atLimit}`]);
  });

  it("fails open when the limiter throws or is missing", async () => {
    const broken = { ...env, MATCHMAKING_LIMIT: { limit: async () => { throw new Error("down"); } } };
    expect((await handleMatchmakeJoin(makeReq({ difficulty: "easy", device_id: "d1" }), broken)).status).toBe(200);
    const missing = { ...env, MATCHMAKING_LIMIT: undefined };
    expect((await handleMatchmakeJoin(makeReq({ difficulty: "easy", device_id: "d2" }), missing)).status).toBe(200);
  });
});
