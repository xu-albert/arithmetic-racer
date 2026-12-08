// Client tests for getStatsByDevice and requestDeviceProof (public/src/stats-api.js).
// Intent: ar-device-id-hardening — GET /api/stats/by-device/:id sends credentials
// and binds a fresh browser once via POST /api/device-proof on 401.

import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { getStatsByDevice, requestDeviceProof } from "./stats-api.js";

const origFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = origFetch;
});

test("getStatsByDevice sends credentials: include and returns stats on 200", async () => {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return Response.json({ total_races: 4, best_time_ms: 19000, best_difficulty: "easy" });
  };

  const stats = await getStatsByDevice("dev-abc");
  assert.deepEqual(stats, { total_races: 4, best_time_ms: 19000, best_difficulty: "easy" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "/api/stats/by-device/dev-abc");
  assert.equal(calls[0].init.credentials, "include");
});

test("getStatsByDevice binds once via POST /api/device-proof on 401 and retries", async () => {
  const calls = [];
  let byDeviceCalls = 0;
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    if (url === "/api/device-proof") {
      return Response.json({ claimProof: "v1.tok.sig", expiresInMs: 600_000 });
    }
    byDeviceCalls += 1;
    if (byDeviceCalls === 1) {
      return new Response("unauthorized", { status: 401 });
    }
    return Response.json({ total_races: 0, best_time_ms: null, best_difficulty: null });
  };

  const stats = await getStatsByDevice("fresh-dev");
  assert.deepEqual(stats, { total_races: 0, best_time_ms: null, best_difficulty: null });
  assert.deepEqual(
    calls.map((c) => c.url),
    ["/api/stats/by-device/fresh-dev", "/api/device-proof", "/api/stats/by-device/fresh-dev"],
  );
  assert.equal(calls[1].init.credentials, "include");
  assert.deepEqual(JSON.parse(calls[1].init.body), { deviceId: "fresh-dev" });
});

test("getStatsByDevice surfaces 401 without looping when /api/device-proof refuses (403)", async () => {
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(url);
    if (url === "/api/device-proof") {
      return Response.json({ error: "device_proof_denied" }, { status: 403 });
    }
    return new Response("unauthorized", { status: 401 });
  };

  await assert.rejects(() => getStatsByDevice("victim-dev"), /by-device 401/);
  assert.deepEqual(calls, ["/api/stats/by-device/victim-dev", "/api/device-proof"]);
});

test("requestDeviceProof returns null when deviceId is missing", async () => {
  assert.equal(await requestDeviceProof(null), null);
  assert.equal(await requestDeviceProof(""), null);
});
