// Mobile backend preparation tests:
//   1. Better Auth bearer() plugin for native HTTP and WebSocket upgrades
//   2. Self-service account deletion (POST /api/auth/delete-user) + D1 cleanup
//      + best-effort Sign in with Apple refresh-token revocation
//   3. Conditional Sign in with Apple provider registration & env caching
//
// Drives the real Worker entry (SELF.fetch), real Better Auth handler, real D1
// schema from migrations/, and real RaceRoom / PublicRaceRoom Durable Objects.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { env, SELF, runInDurableObject } from "cloudflare:test";
import { getAuth, getAuthInstance, _resetAuthCache } from "./auth.js";
import { _setTestUserId } from "./session.js";
import { issueAdmissionPass } from "../server/admission-pass.js";

const ORIGIN = "http://localhost";
// Password hashing (scrypt) in workerd takes ~1-2s per call and longer under
// parallel CI load.
const PASSWORD_TEST_TIMEOUT_MS = 60_000;

function tick(ms = 5) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function absorbCookies(jar, res) {
  for (const line of res.headers.getSetCookie()) {
    const [pair] = line.split(";");
    const eq = pair.indexOf("=");
    if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1));
  }
  return jar;
}

function cookieHeader(jar) {
  return [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
}

async function clearDb() {
  await env.DB.exec("DELETE FROM history_claims");
  await env.DB.exec("DELETE FROM contact_messages");
  await env.DB.exec("DELETE FROM race_results");
  await env.DB.exec("DELETE FROM verification");
  await env.DB.exec("DELETE FROM session");
  await env.DB.exec("DELETE FROM account");
  await env.DB.exec(`DELETE FROM "user"`);
}

/**
 * Sign up via the real Worker /api/auth/sign-up/email endpoint without cookies
 * or Origin (simulating a native mobile client). Returns user, bearer token
 * from `set-auth-token`, cookie jar, and raw response.
 */
async function signUpMobile({ email, password = "mobile-password-123", name = "Mobile Racer", username }) {
  const body = { email, password, name };
  if (username !== undefined) body.username = username;
  const res = await SELF.fetch(`${ORIGIN}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const jar = absorbCookies(new Map(), res);
  const token = res.headers.get("set-auth-token");
  const json = await res.json();
  return { res, user: json.user, token, jar, json };
}

/**
 * Insert a user + session directly in D1 and return a valid signed Bearer token
 * (via better-auth's own session cookie signing) without paying scrypt cost.
 * Used by tests whose focus is D1 cleanup / Apple revocation / WebSocket auth
 * rather than password hashing.
 */
async function seedSessionFor(authInstance, { email, username = null, name = "Seeded Racer" }) {
  const ctx = await authInstance.$context;
  const now = new Date();
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  const userId = `u-${crypto.randomUUID()}`;
  const sessionId = `s-${crypto.randomUUID()}`;
  const rawToken = crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, "");

  await env.DB.batch([
    env.DB
      .prepare(
        `INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt", username)
         VALUES (?, ?, ?, 1, ?, ?, ?)`,
      )
      .bind(userId, name, email, now.toISOString(), now.toISOString(), username),
    env.DB
      .prepare(
        `INSERT INTO session (id, "expiresAt", token, "createdAt", "updatedAt", "userId")
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .bind(sessionId, expiresAt.toISOString(), rawToken, now.toISOString(), now.toISOString(), userId),
  ]);

  // Sign the token with standard base64 HMAC-SHA256 — the exact format
  // better-call's serializeSignedCookie emits in `Set-Cookie` and
  // `set-auth-token`.
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(ctx.secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sigBuf = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(rawToken));
  const sig = btoa(String.fromCharCode(...new Uint8Array(sigBuf)));
  const signedToken = `${rawToken}.${sig}`;
  const cookieName = ctx.authCookies.sessionToken.name;
  const jar = new Map([[cookieName, encodeURIComponent(signedToken)]]);

  return { userId, rawToken, signedToken, jar };
}

/**
 * Open a WebSocket upgrade through the real Worker entry (SELF.fetch), send
 * `hello`, and read back the seat assigned inside the room DO.
 */
async function connectRoomSeat(pathname, headers = {}) {
  const isPublic = pathname.includes("public-race-room");
  const name = isPublic ? `e-${crypto.randomUUID()}` : `mob-${crypto.randomUUID()}`;
  const pass = await issueAdmissionPass(env, name, isPublic ? "public" : "private");
  const url = `${ORIGIN}${pathname.replace("<name>", name)}?admission=${encodeURIComponent(pass)}`;
  const res = await SELF.fetch(url, {
    headers: {
      Upgrade: "websocket",
      ...headers,
    },
  });
  expect(res.status).toBe(101);
  const ws = res.webSocket;
  ws.accept();
  const inbox = [];
  ws.addEventListener("message", (e) => {
    inbox.push(JSON.parse(e.data));
  });
  ws.send(JSON.stringify({
    type: "hello",
    playerId: crypto.randomUUID(),
    handle: "GuestHandle",
    deviceId: "mobile-device-1",
  }));

  const binding = isPublic ? env.PublicRaceRoom : env.RaceRoom;
  const stub = binding.get(binding.idFromName(name));
  const deadline = Date.now() + 4000;
  let seat;
  while (Date.now() < deadline) {
    seat = await runInDurableObject(stub, async (room) => {
      if (!room.state) await room.onStart();
      if (room.state.players.length === 0) return undefined;
      const [p] = room.state.players;
      return { userId: p.userId, handle: p.handle, handleFromAccount: p.handleFromAccount };
    });
    if (seat !== undefined) break;
    await tick();
  }
  ws.close();
  if (seat === undefined) {
    throw new Error(`seat never appeared; saw ${JSON.stringify(inbox.map((m) => m.type))}`);
  }
  return seat;
}

beforeEach(async () => {
  _resetAuthCache();
  _setTestUserId(null);
  await clearDb();
});

afterEach(() => {
  vi.restoreAllMocks();
  _resetAuthCache();
  _setTestUserId(null);
});

// ---------------------------------------------------------------------------
// 1. Better Auth bearer() plugin — HTTP REST + CSRF/CORS + WebSocket upgrades
// ---------------------------------------------------------------------------

describe("Bearer token authentication", { timeout: PASSWORD_TEST_TIMEOUT_MS }, () => {
  it("emits set-auth-token on sign-up and sign-in, and authenticates REST routes without cookies or Origin", async () => {
    const email = "mobile-rest@example.test";
    const password = "strong-password-123";

    const signedUp = await signUpMobile({ email, password, username: "MobileAce" });
    expect(signedUp.res.status).toBe(200);
    expect(signedUp.token).toBeTruthy();
    // Must not add permissive CORS headers.
    expect(signedUp.res.headers.get("access-control-allow-origin")).toBeNull();

    // Sign-in also emits set-auth-token (no Origin or Cookie).
    const signInRes = await SELF.fetch(`${ORIGIN}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password }),
    });
    expect(signInRes.status).toBe(200);
    const bearerToken = signInRes.headers.get("set-auth-token");
    expect(bearerToken).toBeTruthy();
    expect(signInRes.headers.get("access-control-allow-origin")).toBeNull();

    // GET /api/me with Bearer token only (no cookies, no Origin).
    const meRes = await SELF.fetch(`${ORIGIN}/api/me`, {
      headers: { authorization: `Bearer ${bearerToken}` },
    });
    expect(meRes.status).toBe(200);
    const me = await meRes.json();
    expect(me.email).toBe(email);
    expect(me.username).toBe("MobileAce");
    expect(meRes.headers.get("access-control-allow-origin")).toBeNull();

    // POST /api/race-result with Bearer token attributes row to the user.
    const raceRes = await SELF.fetch(`${ORIGIN}/api/race-result`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${bearerToken}`,
      },
      body: JSON.stringify({
        device_id: "ios-device-1",
        difficulty: "easy",
        finished: true,
        finish_time_ms: 15_000,
        problems_total: 10,
        problems_correct: 10,
        problems_attempted: 10,
        avg_time_per_problem_ms: 1500,
        accuracy_pct: 100,
        longest_streak: 10,
      }),
    });
    expect(raceRes.status).toBe(200);
    const { id: raceId } = await raceRes.json();
    expect(raceId).toBeTruthy();
    const storedRace = await env.DB
      .prepare(`SELECT user_id FROM race_results WHERE id = ?`)
      .bind(raceId)
      .first();
    expect(storedRace?.user_id).toBe(signedUp.user.id);

    // GET /api/me/races with Bearer token returns the attributed race.
    const racesRes = await SELF.fetch(`${ORIGIN}/api/me/races`, {
      headers: { authorization: `Bearer ${bearerToken}` },
    });
    expect(racesRes.status).toBe(200);
    const racesBody = await racesRes.json();
    expect(racesBody.races).toHaveLength(1);
    expect(racesBody.races[0].finish_time_ms).toBe(15_000);

    // POST /api/me/username with Bearer token works too.
    const renameRes = await SELF.fetch(`${ORIGIN}/api/me/username`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${bearerToken}`,
      },
      body: JSON.stringify({ username: "MobileAce2" }),
    });
    expect(renameRes.status).toBe(200);
    expect(await renameRes.json()).toEqual({ username: "MobileAce2" });

    // Invalid / forged Bearer token is rejected.
    const badRes = await SELF.fetch(`${ORIGIN}/api/me`, {
      headers: { authorization: "Bearer invalid.tokenvalue" },
    });
    expect(badRes.status).toBe(401);

    // Sign-out via Bearer token (no Cookie, no Origin) revokes the token.
    const signOutRes = await SELF.fetch(`${ORIGIN}/api/auth/sign-out`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${bearerToken}`,
      },
      body: JSON.stringify({}),
    });
    expect(signOutRes.status).toBe(200);
    const afterSignOut = await SELF.fetch(`${ORIGIN}/api/me`, {
      headers: { authorization: `Bearer ${bearerToken}` },
    });
    expect(afterSignOut.status).toBe(401);
  });

  it("authenticates private and public room WebSocket upgrades via Authorization: Bearer identically to cookies", async () => {
    const auth = getAuthInstance(env);
    const { userId, signedToken, jar } = await seedSessionFor(auth, {
      email: "ws-bearer@example.test",
      username: "SocketAce",
    });

    // Private room via Bearer (no Cookie, no Origin) — forged headers are overwritten.
    const privateBearerSeat = await connectRoomSeat("/parties/race-room/<name>", {
      authorization: `Bearer ${signedToken}`,
      "x-arithmetic-user-id": "forged-user",
      "x-arithmetic-username": "ForgedName",
    });
    expect(privateBearerSeat).toEqual({
      userId,
      handle: "SocketAce",
      handleFromAccount: true,
    });

    // Public room via Bearer (no Cookie, no Origin).
    const publicBearerSeat = await connectRoomSeat("/parties/public-race-room/<name>", {
      authorization: `Bearer ${signedToken}`,
      "x-arithmetic-user-id": "forged-user",
      "x-arithmetic-username": "ForgedName",
    });
    expect(publicBearerSeat).toEqual({
      userId,
      handle: "SocketAce",
      handleFromAccount: true,
    });

    // Cookie upgrade produces the exact same seat identity.
    const privateCookieSeat = await connectRoomSeat("/parties/race-room/<name>", {
      cookie: cookieHeader(jar),
    });
    expect(privateCookieSeat).toEqual(privateBearerSeat);

    // Invalid Bearer token leaves the connection as an unauthenticated guest.
    const guestSeat = await connectRoomSeat("/parties/race-room/<name>", {
      authorization: "Bearer not-a-real-token.badsig",
      "x-arithmetic-user-id": "forged-user",
      "x-arithmetic-username": "ForgedName",
    });
    expect(guestSeat).toEqual({
      userId: null,
      handle: "GuestHandle",
      handleFromAccount: false,
    });
  });

  it("preserves web cookie auth and CSRF / trustedOrigins protections", async () => {
    const auth = getAuthInstance(env);
    const { jar } = await seedSessionFor(auth, {
      email: "csrf-check@example.test",
      username: "CookieUser",
    });

    // Cookie-authenticated GET /api/me still works.
    const meRes = await SELF.fetch(`${ORIGIN}/api/me`, {
      headers: { cookie: cookieHeader(jar) },
    });
    expect(meRes.status).toBe(200);
    expect((await meRes.json()).username).toBe("CookieUser");

    // Cookie-authenticated POST to Better Auth WITHOUT Origin must be rejected (CSRF).
    const missingOrigin = await SELF.fetch(`${ORIGIN}/api/auth/delete-user`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: cookieHeader(jar),
      },
      body: JSON.stringify({}),
    });
    expect(missingOrigin.status).toBe(403);

    // Cookie-authenticated POST with untrusted Origin must be rejected (CSRF).
    const evilOrigin = await SELF.fetch(`${ORIGIN}/api/auth/delete-user`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://evil.example",
        cookie: cookieHeader(jar),
      },
      body: JSON.stringify({}),
    });
    expect(evilOrigin.status).toBe(403);

    // User was NOT deleted by either CSRF attempt.
    const stillAlive = await SELF.fetch(`${ORIGIN}/api/me`, {
      headers: { cookie: cookieHeader(jar) },
    });
    expect(stillAlive.status).toBe(200);
  });
});

// ---------------------------------------------------------------------------
// 2. Self-service account deletion (POST /api/auth/delete-user)
// ---------------------------------------------------------------------------

describe("Self-service account deletion", { timeout: PASSWORD_TEST_TIMEOUT_MS }, () => {
  async function seedUserOwnedRows(userId, tag) {
    const now = new Date().toISOString();
    const nowMs = Date.now();
    await env.DB.batch([
      env.DB
        .prepare(
          `INSERT INTO account (id, "accountId", "providerId", "userId", "createdAt", "updatedAt")
           VALUES (?, ?, 'google', ?, ?, ?)`,
        )
        .bind(`acct-${tag}`, `google-sub-${tag}`, userId, now, now),
      env.DB
        .prepare(
          `INSERT INTO race_results
             (id, user_id, device_id, difficulty, finished, finish_time_ms,
              problems_total, problems_correct, problems_attempted,
              avg_time_per_problem_ms, accuracy_pct, longest_streak, played_at)
           VALUES (?, ?, ?, 'easy', 1, 12000, 10, 10, 10, 1200, 100, 10, ?)`,
        )
        .bind(`race-${tag}`, userId, `dev-${tag}`, nowMs),
      env.DB
        .prepare(
          `INSERT INTO contact_messages (id, email, message, kind, user_id, device_id, handled, created_at)
           VALUES (?, ?, 'hello', 'general', ?, ?, 0, ?)`,
        )
        .bind(`msg-${tag}`, `${tag}@example.test`, userId, `dev-${tag}`, nowMs),
      env.DB
        .prepare(
          `INSERT INTO history_claims (id, user_id, device_id, source, claimed, left_unclaimed, created_at)
           VALUES (?, ?, ?, 'signup', 1, 0, ?)`,
        )
        .bind(`claim-${tag}`, userId, `dev-${tag}`, nowMs),
      env.DB
        .prepare(
          `INSERT INTO verification (id, identifier, value, "expiresAt", "createdAt", "updatedAt")
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .bind(`ver-${tag}`, `reset-password:tok-${tag}`, userId, new Date(nowMs + 60_000).toISOString(), now, now),
    ]);
  }

  it("deletes a Bearer-authenticated user, invalidates all sessions, and cleanly unlinks/removes D1 rows without touching other users", async () => {
    const auth = getAuthInstance(env);
    const victim = await seedSessionFor(auth, {
      email: "delete-bearer@example.test",
      username: "GoingAway",
    });
    // Add a second session for the same user to confirm all sessions die.
    const secondSessionToken = "second-session-token-" + crypto.randomUUID();
    const nowIso = new Date().toISOString();
    await env.DB
      .prepare(
        `INSERT INTO session (id, "expiresAt", token, "createdAt", "updatedAt", "userId")
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .bind("s-extra", new Date(Date.now() + 60_000).toISOString(), secondSessionToken, nowIso, nowIso, victim.userId)
      .run();

    const bystander = await seedSessionFor(auth, {
      email: "bystander@example.test",
      username: "StaysHere",
    });

    await seedUserOwnedRows(victim.userId, "victim");
    await seedUserOwnedRows(bystander.userId, "bystander");

    // Native mobile call: Authorization: Bearer only, no Cookie, no Origin.
    const delRes = await SELF.fetch(`${ORIGIN}/api/auth/delete-user`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${victim.signedToken}`,
      },
      body: JSON.stringify({}),
    });
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ success: true, message: "User deleted" });

    // Core auth tables: victim completely removed, bystander intact.
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM "user" WHERE id = ?`).bind(victim.userId).first("n")).toBe(0);
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM session WHERE "userId" = ?`).bind(victim.userId).first("n")).toBe(0);
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM account WHERE "userId" = ?`).bind(victim.userId).first("n")).toBe(0);
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM verification WHERE value = ?`).bind(victim.userId).first("n")).toBe(0);

    // Referenced tables: zero orphaned user_id values, rows anonymized (user_id IS NULL).
    const victimRace = await env.DB.prepare(`SELECT id, user_id FROM race_results WHERE id = 'race-victim'`).first();
    expect(victimRace).toEqual({ id: "race-victim", user_id: null });
    const victimMsg = await env.DB.prepare(`SELECT id, user_id FROM contact_messages WHERE id = 'msg-victim'`).first();
    expect(victimMsg).toEqual({ id: "msg-victim", user_id: null });
    const victimClaim = await env.DB.prepare(`SELECT id, user_id FROM history_claims WHERE id = 'claim-victim'`).first();
    expect(victimClaim).toEqual({ id: "claim-victim", user_id: null });

    // Bystander's rows are completely untouched.
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM "user" WHERE id = ?`).bind(bystander.userId).first("n")).toBe(1);
    expect(await env.DB.prepare(`SELECT user_id FROM race_results WHERE id = 'race-bystander'`).first("user_id")).toBe(bystander.userId);
    expect(await env.DB.prepare(`SELECT user_id FROM contact_messages WHERE id = 'msg-bystander'`).first("user_id")).toBe(bystander.userId);
    expect(await env.DB.prepare(`SELECT user_id FROM history_claims WHERE id = 'claim-bystander'`).first("user_id")).toBe(bystander.userId);
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM verification WHERE value = ?`).bind(bystander.userId).first("n")).toBe(1);

    // Deleted user's Bearer tokens (both sessions) are immediately rejected.
    const afterPrimary = await SELF.fetch(`${ORIGIN}/api/me`, {
      headers: { authorization: `Bearer ${victim.signedToken}` },
    });
    expect(afterPrimary.status).toBe(401);
    const afterExtra = await SELF.fetch(`${ORIGIN}/api/me`, {
      headers: { authorization: `Bearer ${secondSessionToken}` },
    });
    expect(afterExtra.status).toBe(401);

    // Bystander's session still works.
    const bystanderMe = await SELF.fetch(`${ORIGIN}/api/me`, {
      headers: { authorization: `Bearer ${bystander.signedToken}` },
    });
    expect(bystanderMe.status).toBe(200);
  });

  it("deletes a cookie-authenticated web user (rejecting wrong password, accepting valid password)", async () => {
    const email = "delete-cookie@example.test";
    const password = "correct-horse-battery";
    const { user, jar } = await signUpMobile({ email, password, username: "CookieGone" });

    // Wrong password must fail and preserve the account.
    const wrongPw = await SELF.fetch(`${ORIGIN}/api/auth/delete-user`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: ORIGIN,
        cookie: cookieHeader(jar),
      },
      body: JSON.stringify({ password: "wrong-password" }),
    });
    expect(wrongPw.status).toBe(400);
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM "user" WHERE id = ?`).bind(user.id).first("n")).toBe(1);

    // Valid password + trusted Origin deletes the account and invalidates the cookie session.
    const okRes = await SELF.fetch(`${ORIGIN}/api/auth/delete-user`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: ORIGIN,
        cookie: cookieHeader(jar),
      },
      body: JSON.stringify({ password }),
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ success: true, message: "User deleted" });
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM "user" WHERE id = ?`).bind(user.id).first("n")).toBe(0);
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM session WHERE "userId" = ?`).bind(user.id).first("n")).toBe(0);
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM account WHERE "userId" = ?`).bind(user.id).first("n")).toBe(0);

    // Replaying the old cookie fails.
    const afterMe = await SELF.fetch(`${ORIGIN}/api/me`, {
      headers: { cookie: cookieHeader(jar) },
    });
    expect(afterMe.status).toBe(401);
  });

  it("rejects unauthenticated delete-user requests with 401", async () => {
    const res = await SELF.fetch(`${ORIGIN}/api/auth/delete-user`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(401);
  });

  it("revokes an Apple refresh token in beforeDelete when Apple credentials are configured", async () => {
    const appleEnv = {
      ...env,
      BETTER_AUTH_URL: ORIGIN,
      BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret-0123",
      APPLE_CLIENT_ID: "com.arithmeticracer.web",
      APPLE_CLIENT_SECRET: "apple-client-secret-jwt",
      APPLE_APP_BUNDLE_ID: "com.arithmeticracer.app",
    };
    const auth = getAuth(appleEnv);
    const { userId, signedToken } = await seedSessionFor(auth, {
      email: "apple-user@privaterelay.appleid.com",
      username: "AppleRacer",
    });

    const nowIso = new Date().toISOString();
    await env.DB
      .prepare(
        `INSERT INTO account (id, "accountId", "providerId", "userId", "refreshToken", "createdAt", "updatedAt")
         VALUES ('acct-apple-1', 'apple-sub-1', 'apple', ?, 'apple-refresh-tok-xyz', ?, ?)`,
      )
      .bind(userId, nowIso, nowIso)
      .run();

    const revokeCalls = [];
    let bodyCancelled = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url === "https://appleid.apple.com/auth/revoke") {
        revokeCalls.push({
          url,
          method: init.method,
          body: init.body,
          headers: init.headers,
          signal: init.signal,
        });
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array([111, 107]));
          },
          cancel() {
            bodyCancelled = true;
          },
        });
        return new Response(stream, { status: 200 });
      }
      throw new Error(`unexpected outbound fetch: ${url}`);
    });

    const res = await auth.handler(
      new Request(`${ORIGIN}/api/auth/delete-user`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${signedToken}`,
        },
        body: JSON.stringify({}),
      }),
    );
    expect(res.status).toBe(200);
    expect(revokeCalls).toHaveLength(1);
    expect(revokeCalls[0].signal).toBeInstanceOf(AbortSignal);
    expect(bodyCancelled).toBe(true);
    const params = new URLSearchParams(revokeCalls[0].body);
    expect(params.get("client_id")).toBe("com.arithmeticracer.web");
    expect(params.get("client_secret")).toBe("apple-client-secret-jwt");
    expect(params.get("token")).toBe("apple-refresh-tok-xyz");
    expect(params.get("token_type_hint")).toBe("refresh_token");
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM "user" WHERE id = ?`).bind(userId).first("n")).toBe(0);
  });

  it("never blocks deletion when Apple creds are absent or Apple revoke fails", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    // Case A: Apple account with refresh token, but Apple credentials are NOT configured.
    const noAppleAuth = getAuth({
      ...env,
      BETTER_AUTH_URL: ORIGIN,
      BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret-0123",
    });
    const userA = await seedSessionFor(noAppleAuth, { email: "apple-nocreds@example.test" });
    const nowIso = new Date().toISOString();
    await env.DB
      .prepare(
        `INSERT INTO account (id, "accountId", "providerId", "userId", "refreshToken", "createdAt", "updatedAt")
         VALUES ('acct-apple-nocreds', 'apple-sub-a', 'apple', ?, 'rt-a', ?, ?)`,
      )
      .bind(userA.userId, nowIso, nowIso)
      .run();

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("should not call fetch"));
    const resA = await noAppleAuth.handler(
      new Request(`${ORIGIN}/api/auth/delete-user`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${userA.signedToken}`,
        },
        body: JSON.stringify({}),
      }),
    );
    expect(resA.status).toBe(200);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM "user" WHERE id = ?`).bind(userA.userId).first("n")).toBe(0);

    // Case B: Apple credentials configured, but Apple's revoke endpoint returns 500.
    const appleAuth = getAuth({
      ...env,
      BETTER_AUTH_URL: ORIGIN,
      BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret-0123",
      APPLE_CLIENT_ID: "com.arithmeticracer.web",
      APPLE_CLIENT_SECRET: "apple-client-secret-jwt",
    });
    const userB = await seedSessionFor(appleAuth, { email: "apple-500@example.test" });
    await env.DB
      .prepare(
        `INSERT INTO account (id, "accountId", "providerId", "userId", "refreshToken", "createdAt", "updatedAt")
         VALUES ('acct-apple-500', 'apple-sub-b', 'apple', ?, 'rt-b', ?, ?)`,
      )
      .bind(userB.userId, nowIso, nowIso)
      .run();

    fetchSpy.mockResolvedValueOnce(new Response("upstream error", { status: 500 }));
    const resB = await appleAuth.handler(
      new Request(`${ORIGIN}/api/auth/delete-user`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${userB.signedToken}`,
        },
        body: JSON.stringify({}),
      }),
    );
    expect(resB.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM "user" WHERE id = ?`).bind(userB.userId).first("n")).toBe(0);

    // Case C: Apple credentials configured, but fetch rejects with a network error.
    const userC = await seedSessionFor(appleAuth, { email: "apple-neterr@example.test" });
    await env.DB
      .prepare(
        `INSERT INTO account (id, "accountId", "providerId", "userId", "refreshToken", "createdAt", "updatedAt")
         VALUES ('acct-apple-neterr', 'apple-sub-c', 'apple', ?, 'rt-c', ?, ?)`,
      )
      .bind(userC.userId, nowIso, nowIso)
      .run();

    fetchSpy.mockRejectedValueOnce(new Error("network unreachable"));
    const resC = await appleAuth.handler(
      new Request(`${ORIGIN}/api/auth/delete-user`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${userC.signedToken}`,
        },
        body: JSON.stringify({}),
      }),
    );
    expect(resC.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM "user" WHERE id = ?`).bind(userC.userId).first("n")).toBe(0);

    expect(warnSpy).toHaveBeenCalled();
    expect(errSpy).toHaveBeenCalledTimes(2);
  });
});

// ---------------------------------------------------------------------------
// 3. Optional Sign in with Apple provider config & env snapshotting
// ---------------------------------------------------------------------------

describe("Conditional Sign in with Apple provider and auth instance caching", () => {
  const baseEnv = {
    ...env,
    BETTER_AUTH_URL: "https://arithmeticracer.com",
    BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret-0123",
    GOOGLE_CLIENT_ID: "google-id",
    GOOGLE_CLIENT_SECRET: "google-secret",
  };

  it("omits the apple provider and does not trust appleid.apple.com when Apple env vars are absent or incomplete", async () => {
    const auth = getAuth(baseEnv);
    const ctx = await auth.$context;
    expect(ctx.socialProviders.map((p) => p.id)).toEqual(["google"]);
    expect(ctx.isTrustedOrigin("https://appleid.apple.com")).toBe(false);

    // Only APPLE_CLIENT_ID (neither secret nor bundle id) also leaves Apple disabled.
    const partial = getAuth({ ...baseEnv, APPLE_CLIENT_ID: "com.arithmeticracer.web" });
    const partialCtx = await partial.$context;
    expect(partialCtx.socialProviders.map((p) => p.id)).toEqual(["google"]);
    expect(partialCtx.isTrustedOrigin("https://appleid.apple.com")).toBe(false);

    const socialRes = await auth.handler(
      new Request("https://arithmeticracer.com/api/auth/sign-in/social", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://arithmeticracer.com",
        },
        body: JSON.stringify({ provider: "apple", callbackURL: "/" }),
      }),
    );
    expect(socialRes.status).toBe(404);
  });

  it("registers the apple provider for web OAuth when APPLE_CLIENT_ID and APPLE_CLIENT_SECRET are set", async () => {
    const auth = getAuth({
      ...baseEnv,
      APPLE_CLIENT_ID: "com.arithmeticracer.web",
      APPLE_CLIENT_SECRET: "apple-secret-jwt",
      APPLE_APP_BUNDLE_ID: "com.arithmeticracer.app",
    });
    const ctx = await auth.$context;
    const appleProvider = ctx.socialProviders.find((p) => p.id === "apple");
    expect(appleProvider).toBeDefined();
    expect(appleProvider.options.clientId).toBe("com.arithmeticracer.web");
    expect(appleProvider.options.clientSecret).toBe("apple-secret-jwt");
    expect(appleProvider.options.appBundleIdentifier).toBe("com.arithmeticracer.app");
    expect(ctx.isTrustedOrigin("https://appleid.apple.com")).toBe(true);
    expect(ctx.isTrustedOrigin("https://evil.example")).toBe(false);

    // Initiating web Apple sign-in builds an appleid.apple.com authorization URL.
    const startRes = await auth.handler(
      new Request("https://arithmeticracer.com/api/auth/sign-in/social", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://arithmeticracer.com",
        },
        body: JSON.stringify({ provider: "apple", callbackURL: "/" }),
      }),
    );
    expect(startRes.status).toBe(200);
    const { url } = await startRes.json();
    const authUrl = new URL(url);
    expect(authUrl.origin).toBe("https://appleid.apple.com");
    expect(authUrl.searchParams.get("client_id")).toBe("com.arithmeticracer.web");
  });

  it("registers the apple provider for native idToken verification when APPLE_CLIENT_ID and APPLE_APP_BUNDLE_ID are set", async () => {
    const auth = getAuth({
      ...baseEnv,
      APPLE_CLIENT_ID: "com.arithmeticracer.web",
      APPLE_APP_BUNDLE_ID: "com.arithmeticracer.app",
    });
    const ctx = await auth.$context;
    const appleProvider = ctx.socialProviders.find((p) => p.id === "apple");
    expect(appleProvider).toBeDefined();
    expect(appleProvider.options.clientId).toBe("com.arithmeticracer.web");
    expect(appleProvider.options.appBundleIdentifier).toBe("com.arithmeticracer.app");
    expect(appleProvider.options.clientSecret).toBeUndefined();
    // Without web clientSecret, appleid.apple.com form_post origin is not added.
    expect(ctx.isTrustedOrigin("https://appleid.apple.com")).toBe(false);
  });

  it("rebuilds the cached auth instance when any Apple env secret changes", () => {
    _resetAuthCache();
    const none = getAuthInstance({ ...baseEnv });
    expect(getAuthInstance({ ...baseEnv })).toBe(none);

    const withId = getAuthInstance({
      ...baseEnv,
      APPLE_CLIENT_ID: "com.arithmeticracer.web",
      APPLE_CLIENT_SECRET: "secret-1",
    });
    expect(withId).not.toBe(none);
    expect(
      getAuthInstance({
        ...baseEnv,
        APPLE_CLIENT_ID: "com.arithmeticracer.web",
        APPLE_CLIENT_SECRET: "secret-1",
      }),
    ).toBe(withId);

    const diffSecret = getAuthInstance({
      ...baseEnv,
      APPLE_CLIENT_ID: "com.arithmeticracer.web",
      APPLE_CLIENT_SECRET: "secret-2",
    });
    expect(diffSecret).not.toBe(withId);

    const diffBundle = getAuthInstance({
      ...baseEnv,
      APPLE_CLIENT_ID: "com.arithmeticracer.web",
      APPLE_CLIENT_SECRET: "secret-2",
      APPLE_APP_BUNDLE_ID: "com.arithmeticracer.app",
    });
    expect(diffBundle).not.toBe(diffSecret);

    const diffClientId = getAuthInstance({
      ...baseEnv,
      APPLE_CLIENT_ID: "com.arithmeticracer.web2",
      APPLE_CLIENT_SECRET: "secret-2",
      APPLE_APP_BUNDLE_ID: "com.arithmeticracer.app",
    });
    expect(diffClientId).not.toBe(diffBundle);
  });
});
