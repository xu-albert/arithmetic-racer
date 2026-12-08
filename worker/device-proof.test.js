// Tests for server-minted, browser-bound device_id proofs (worker/device-proof.js
// and POST /api/device-proof) — intent: ar-device-id-hardening.
//
// Runs under @cloudflare/vitest-pool-workers against real D1.

import { describe, it, expect, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import {
  DEVICE_BIND_COOKIE,
  DEVICE_BIND_TTL_MS,
  CLAIM_PROOF_TTL_MS,
  issueDeviceBindCookieValue,
  verifyDeviceBindCookie,
  issueDeviceClaimProof,
  verifyDeviceClaimProof,
} from "./device-proof.js";
import { handleDeviceProof } from "./routes/device-proof.js";
import { handleRaceResult } from "./routes/race-result.js";

const NOW = Date.UTC(2026, 11, 8, 12, 0, 0);

beforeEach(async () => {
  await env.DB.exec("DELETE FROM race_results");
});

async function seedRace(deviceId) {
  await env.DB.prepare(
    `INSERT INTO race_results (
       id, user_id, device_id, difficulty, finished, finish_time_ms,
       problems_total, problems_correct, problems_attempted,
       avg_time_per_problem_ms, accuracy_pct, longest_streak, played_at
     ) VALUES (?,NULL,?,'easy',1,30000,10,10,10,3000,100,10,?)`,
  )
    .bind(crypto.randomUUID(), deviceId, Date.now())
    .run();
}

function cookiePairFromResponse(res) {
  const setCookie = res.headers.get("set-cookie");
  if (!setCookie) return null;
  return setCookie.split(";")[0];
}

describe("device-proof crypto primitives", () => {
  it("verifies a signed ar_device_bind cookie for the bound device and rejects mismatches or expiry", async () => {
    const { value, bindId } = await issueDeviceBindCookieValue(env, "dev-1", { now: NOW });
    const req = new Request("https://arithmeticracer.com/api/stats/by-device/dev-1", {
      headers: { cookie: `${DEVICE_BIND_COOKIE}=${value}` },
    });

    const verified = await verifyDeviceBindCookie(req, env, "dev-1", { now: NOW + 1000 });
    expect(verified).toMatchObject({ deviceId: "dev-1", bindId });

    expect(await verifyDeviceBindCookie(req, env, "dev-2", { now: NOW + 1000 })).toBeNull();
    expect(await verifyDeviceBindCookie(req, env, "dev-1", { now: NOW + DEVICE_BIND_TTL_MS })).toBeNull();

    const tampered = new Request("https://arithmeticracer.com/api/stats/by-device/dev-1", {
      headers: { cookie: `${DEVICE_BIND_COOKIE}=${value.slice(0, -2)}AA` },
    });
    expect(await verifyDeviceBindCookie(tampered, env, "dev-1", { now: NOW + 1000 })).toBeNull();
  });

  it("requires both a matching browser cookie and an unexpired claimProof with the same bindId", async () => {
    const { value, bindId } = await issueDeviceBindCookieValue(env, "dev-1", { now: NOW });
    const proof = await issueDeviceClaimProof(env, "dev-1", bindId, { now: NOW });
    const req = new Request("https://arithmeticracer.com/api/me/username", {
      headers: { cookie: `${DEVICE_BIND_COOKIE}=${value}` },
    });

    expect(
      await verifyDeviceClaimProof(req, env, { deviceId: "dev-1", claimProof: proof, now: NOW + 1000 }),
    ).toBe(true);

    // Expired claimProof (past 10 min TTL) fails even while the 7-day cookie is still valid.
    expect(
      await verifyDeviceClaimProof(req, env, {
        deviceId: "dev-1",
        claimProof: proof,
        now: NOW + CLAIM_PROOF_TTL_MS,
      }),
    ).toBe(false);

    // Domain separation: the bind cookie value itself must never validate as a claimProof.
    expect(
      await verifyDeviceClaimProof(req, env, { deviceId: "dev-1", claimProof: value, now: NOW + 1000 }),
    ).toBe(false);

    // Proof bound to a different browser's bindId fails even for the same deviceId.
    const otherBrowser = await issueDeviceBindCookieValue(env, "dev-1", { now: NOW });
    const otherReq = new Request("https://arithmeticracer.com/api/me/username", {
      headers: { cookie: `${DEVICE_BIND_COOKIE}=${otherBrowser.value}` },
    });
    expect(
      await verifyDeviceClaimProof(otherReq, env, { deviceId: "dev-1", claimProof: proof, now: NOW + 1000 }),
    ).toBe(false);

    // Missing cookie fails even with a valid claimProof.
    const bareReq = new Request("https://arithmeticracer.com/api/me/username");
    expect(
      await verifyDeviceClaimProof(bareReq, env, { deviceId: "dev-1", claimProof: proof, now: NOW + 1000 }),
    ).toBe(false);
  });
});

describe("POST /api/device-proof", () => {
  it("binds a fresh device_id with an HttpOnly cookie and returns a verifiable claimProof", async () => {
    const res = await handleDeviceProof(
      new Request("https://arithmeticracer.com/api/device-proof", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ deviceId: "fresh-dev" }),
      }),
      env,
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const setCookie = res.headers.get("set-cookie");
    expect(setCookie).toContain(`${DEVICE_BIND_COOKIE}=`);
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");
    expect(setCookie).toContain("Secure");

    const body = await res.json();
    expect(body.expiresInMs).toBe(CLAIM_PROOF_TTL_MS);
    expect(typeof body.claimProof).toBe("string");

    const followUp = new Request("https://arithmeticracer.com/api/me/username", {
      headers: { cookie: cookiePairFromResponse(res) },
    });
    expect(
      await verifyDeviceClaimProof(followUp, env, { deviceId: "fresh-dev", claimProof: body.claimProof }),
    ).toBe(true);
  });

  it("refuses with 403 when an unbound caller asks for a proof on a device_id that already raced", async () => {
    await seedRace("victim-dev");

    const res = await handleDeviceProof(
      new Request("https://arithmeticracer.com/api/device-proof", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ deviceId: "victim-dev" }),
      }),
      env,
    );

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "device_proof_denied" });
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it("re-issues a fresh claimProof when the already-bound browser presents its cookie after racing", async () => {
    const first = await handleDeviceProof(
      new Request("http://localhost/api/device-proof", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ deviceId: "owner-dev" }),
      }),
      env,
    );
    expect(first.status).toBe(200);
    const cookie = cookiePairFromResponse(first);

    await seedRace("owner-dev");

    const second = await handleDeviceProof(
      new Request("http://localhost/api/device-proof", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ deviceId: "owner-dev" }),
      }),
      env,
    );
    expect(second.status).toBe(200);
    const { claimProof } = await second.json();
    const verifyReq = new Request("http://localhost/api/me/username", { headers: { cookie } });
    expect(await verifyDeviceClaimProof(verifyReq, env, { deviceId: "owner-dev", claimProof })).toBe(true);
  });

  it("rejects malformed or missing deviceId with 400", async () => {
    const res = await handleDeviceProof(
      new Request("http://localhost/api/device-proof", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ deviceId: "" }),
      }),
      env,
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_device_id" });
  });
});

describe("first-race binding on POST /api/race-result", () => {
  const validBody = (device_id) => ({
    device_id,
    difficulty: "easy",
    finished: true,
    finish_time_ms: 25000,
    problems_total: 10,
    problems_correct: 10,
    problems_attempted: 10,
    avg_time_per_problem_ms: 2500,
    accuracy_pct: 100,
    longest_streak: 10,
  });

  it("sets ar_device_bind on a brand-new device's first solo race", async () => {
    const res = await handleRaceResult(
      new Request("http://localhost/api/race-result", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(validBody("solo-fresh")),
      }),
      env,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toContain(`${DEVICE_BIND_COOKIE}=`);
  });

  it("does NOT set ar_device_bind when an unbound caller posts under an already-seen device_id", async () => {
    await seedRace("solo-existing");
    const res = await handleRaceResult(
      new Request("http://localhost/api/race-result", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(validBody("solo-existing")),
      }),
      env,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toBeNull();
  });
});
