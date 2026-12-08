// Account-linking tests for the better-auth config in worker/auth.js.
//
// Drives the real auth handler against this file's D1: email sign-up, the
// Google OAuth redirect and callback, and password reset. Only the outside
// services are stubbed. Google's token endpoint answers with an id_token
// carrying whatever identity the test chooses, which better-auth 1.6.9 decodes
// without verifying (a code-flow token comes straight from Google over TLS).
// Resend records the emails it is asked to send, which is how a test reads the
// reset link out of the owner's inbox.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { env } from "cloudflare:test";
import { getAuth, getAuthInstance, _resetAuthCache } from "./auth.js";
import { readSessionUser, _setTestUserId } from "./session.js";

const ORIGIN = "http://localhost";
const EMAIL = "victim@gmail.com";
const PASSWORD = "attacker-password-123";
const NEW_PASSWORD = "owner-password-456";
const GOOGLE_SUB = "google-sub-victim";
const STRANGER_SUB = "google-sub-stranger";
const GOOGLE_RETURN_URL = "/?auth=google";
// Every password hash or check is a scrypt run of well over a second under
// workerd (and longer under parallel suite load alongside mobile-auth.test.js),
// so a test that signs up, resets and signs in twice needs headroom above
// vitest's 5s default.
const PASSWORD_TEST_TIMEOUT_MS = 60_000;

const authEnv = {
  ...env,
  BETTER_AUTH_URL: ORIGIN,
  BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret-0123",
  GOOGLE_CLIENT_ID: "test-client-id",
  GOOGLE_CLIENT_SECRET: "test-client-secret",
  RESEND_API_KEY: "test-resend-key",
  EMAIL_FROM: "Arithmetic Racer <noreply@arithmeticracer.com>",
};

let auth;
// Distinct client IP per test so better-auth's enabled rate limiter isolates
// tests from each other instead of sharing the fallback bucket.
let testIpCounter = 0;
let testClientIp = "198.51.100.1";
// The identity Google's stubbed token endpoint vouches for next.
let googleIdentity;
// Every email the stubbed Resend endpoint was asked to send.
let emails;

beforeEach(async () => {
  testIpCounter += 1;
  testClientIp = `198.51.100.${(testIpCounter % 250) + 1}`;
  await env.DB.exec("DELETE FROM race_results");
  await env.DB.exec("DELETE FROM session");
  await env.DB.exec("DELETE FROM account");
  await env.DB.exec(`DELETE FROM "user"`);
  auth = getAuth(authEnv);
  googleIdentity = null;
  emails = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === "https://api.resend.com/emails") {
      emails.push(JSON.parse(init.body));
      return Response.json({ id: "email_test_123" });
    }
    if (!url.startsWith("https://oauth2.googleapis.com/token")) {
      throw new Error(`unexpected outbound fetch: ${url}`);
    }
    return Response.json({
      access_token: "google-access-token",
      id_token: googleIdToken(googleIdentity),
      token_type: "Bearer",
      expires_in: 3600,
      scope: "openid email profile",
    });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

// --- helpers ---------------------------------------------------------------

function b64url(obj) {
  return btoa(JSON.stringify(obj)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function googleIdToken(identity) {
  return `${b64url({ alg: "RS256", typ: "JWT" })}.${b64url({
    iss: "https://accounts.google.com",
    aud: authEnv.GOOGLE_CLIENT_ID,
    sub: identity.sub,
    email: identity.email,
    email_verified: identity.emailVerified ?? true,
    name: "Google Name",
  })}.sig`;
}

/** Merge a response's Set-Cookie headers into a `name=value; ...` jar. */
function absorbCookies(jar, res) {
  for (const line of res.headers.getSetCookie()) {
    const [pair] = line.split(";");
    const eq = pair.indexOf("=");
    jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1));
  }
  return jar;
}

function cookieHeader(jar) {
  return [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
}

async function call(path, { method = "GET", body, jar = new Map(), ip = testClientIp } = {}) {
  const headers = { origin: ORIGIN, "cf-connecting-ip": ip };
  if (body) headers["content-type"] = "application/json";
  if (jar.size) headers.cookie = cookieHeader(jar);
  const res = await auth.handler(
    new Request(`${ORIGIN}/api/auth${path}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      redirect: "manual",
    }),
  );
  absorbCookies(jar, res);
  return res;
}

/** Register a password account; `jar` ends up holding its autoSignIn session. */
async function signUpWithPassword(jar = new Map()) {
  const res = await call("/sign-up/email", {
    method: "POST",
    body: { email: EMAIL, password: PASSWORD, name: "Squatter" },
    jar,
  });
  expect(res.status).toBe(200);
  return (await res.json()).user;
}

async function signInWithPassword(password = PASSWORD) {
  const jar = new Map();
  const res = await call("/sign-in/email", {
    method: "POST",
    body: { email: EMAIL, password },
    jar,
  });
  return { res, jar };
}

/**
 * Run the Google redirect round trip the way the client starts it, then land
 * on the callback as Google would. Returns the callback response and the
 * cookie jar the browser ends up holding.
 */
async function googleRoundTrip(identity) {
  googleIdentity = identity;
  testIpCounter += 1;
  const ip = `198.51.100.${(testIpCounter % 250) + 1}`;
  const jar = new Map();
  const start = await call("/sign-in/social", {
    method: "POST",
    body: {
      provider: "google",
      callbackURL: GOOGLE_RETURN_URL,
      errorCallbackURL: GOOGLE_RETURN_URL,
    },
    jar,
    ip,
  });
  expect(start.status).toBe(200);
  const { url } = await start.json();
  const state = new URL(url).searchParams.get("state");
  const res = await call(`/callback/google?code=test-code&state=${state}`, { jar, ip });
  return { res, jar };
}

/** The app page a redirect lands on, reduced to what the client reads off it. */
function landing(res) {
  const url = new URL(res.headers.get("location"), ORIGIN);
  return {
    path: url.pathname,
    auth: url.searchParams.get("auth"),
    error: url.searchParams.get("error"),
  };
}

/** Request a reset, follow the link from the emailed message, set a new password. */
async function resetPassword() {
  const request = await call("/request-password-reset", {
    method: "POST",
    body: { email: EMAIL, redirectTo: `${ORIGIN}/reset-password.html` },
  });
  expect(request.status).toBe(200);
  const email = emails.findLast((e) => e.to === EMAIL && /reset/i.test(e.subject));
  expect(email).toBeDefined();
  const resetUrlMatch = email.text.match(/https?:\/\/\S+/);
  expect(resetUrlMatch).not.toBeNull();
  const token = new URL(resetUrlMatch[0]).pathname.split("/").pop();

  const res = await call("/reset-password", {
    method: "POST",
    body: { token, newPassword: NEW_PASSWORD },
  });
  expect(res.status).toBe(200);
}

async function sessionUser(jar) {
  const res = await call("/get-session", { jar });
  const body = await res.json();
  return body?.user ?? null;
}

async function accountsFor(userId) {
  const { results } = await env.DB
    .prepare(`SELECT "providerId", "accountId" FROM account WHERE "userId" = ? ORDER BY "providerId"`)
    .bind(userId)
    .all();
  return results;
}

async function userRow(email = EMAIL) {
  return env.DB.prepare(`SELECT id, "emailVerified" FROM "user" WHERE email = ?`).bind(email).first();
}

/**
 * The row a stranger's unverified Google identity left before such sign-ups
 * were refused: an unverified user whose only account is that identity.
 */
async function seedGoogleSquat() {
  const id = "google-squat-user";
  const now = new Date().toISOString();
  await env.DB.batch([
    env.DB
      .prepare(
        `INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
         VALUES (?, 'Stranger', ?, 0, ?, ?)`,
      )
      .bind(id, EMAIL, now, now),
    env.DB
      .prepare(
        `INSERT INTO account (id, "accountId", "providerId", "userId", "createdAt", "updatedAt")
         VALUES ('google-squat-account', ?, 'google', ?, ?, ?)`,
      )
      .bind(STRANGER_SUB, id, now, now),
  ]);
  return id;
}

// --- tests -----------------------------------------------------------------

describe("Google sign-in into a pre-registered unverified account", { timeout: PASSWORD_TEST_TIMEOUT_MS }, () => {
  it("refuses the link: no Google account, no verified flag, no session", async () => {
    // A stranger registers the victim's address with a password and never
    // verifies it; later the victim signs in with Google.
    const squatter = await signUpWithPassword();
    expect((await userRow()).emailVerified).toBe(0);

    const { res, jar } = await googleRoundTrip({ sub: GOOGLE_SUB, email: EMAIL });

    expect(res.status).toBe(302);
    expect(await sessionUser(jar)).toBeNull();
    expect(await accountsFor(squatter.id)).toEqual([
      { providerId: "credential", accountId: squatter.id },
    ]);
    expect((await userRow()).emailVerified).toBe(0);
  });

  it("sends the browser back into the app with the reason, not to better-auth's error page", async () => {
    await signUpWithPassword();

    const { res } = await googleRoundTrip({ sub: GOOGLE_SUB, email: EMAIL });

    expect(landing(res)).toEqual({
      path: "/",
      auth: "google",
      error: "ACCOUNT_LINK_REQUIRES_VERIFIED_EMAIL",
    });
  });

  it("keeps refusing on a second attempt", async () => {
    await signUpWithPassword();
    await googleRoundTrip({ sub: GOOGLE_SUB, email: EMAIL });
    const { res, jar } = await googleRoundTrip({ sub: GOOGLE_SUB, email: EMAIL });

    expect(landing(res).error).toBe("ACCOUNT_LINK_REQUIRES_VERIFIED_EMAIL");
    expect(await sessionUser(jar)).toBeNull();
  });
});

describe("the owner taking a squatted address back with a password reset", { timeout: PASSWORD_TEST_TIMEOUT_MS }, () => {
  it("verifies the email, so the owner's Google sign-in then joins the account", async () => {
    const squatter = await signUpWithPassword();

    await resetPassword();
    expect((await userRow()).emailVerified).toBe(1);

    const { res, jar } = await googleRoundTrip({ sub: GOOGLE_SUB, email: EMAIL });
    expect(res.headers.get("location")).toBe(GOOGLE_RETURN_URL);
    expect((await sessionUser(jar))?.id).toBe(squatter.id);
    expect(await accountsFor(squatter.id)).toEqual([
      { providerId: "credential", accountId: squatter.id },
      { providerId: "google", accountId: GOOGLE_SUB },
    ]);
  });

  it("signs the squatter out and locks their password out", async () => {
    const squatterJar = new Map();
    await signUpWithPassword(squatterJar);
    expect(await sessionUser(squatterJar)).not.toBeNull();

    await resetPassword();

    expect(await sessionUser(squatterJar)).toBeNull();
    expect((await signInWithPassword(PASSWORD)).res.status).toBe(401);
    expect((await signInWithPassword(NEW_PASSWORD)).res.status).toBe(200);
  });

  it("detaches a stranger's Google identity, so only the owner's Google sign-in reaches the account", async () => {
    const squatId = await seedGoogleSquat();
    const stranger = { sub: STRANGER_SUB, email: EMAIL, emailVerified: false };
    const owner = { sub: GOOGLE_SUB, email: EMAIL };
    const strangerJar = (await googleRoundTrip(stranger)).jar;
    expect((await sessionUser(strangerJar))?.id).toBe(squatId);

    const refused = await googleRoundTrip(owner);
    expect(landing(refused.res).error).toBe("ACCOUNT_LINK_REQUIRES_VERIFIED_EMAIL");
    expect(await sessionUser(refused.jar)).toBeNull();

    await resetPassword();

    expect(await sessionUser(strangerJar)).toBeNull();
    expect(await sessionUser((await googleRoundTrip(stranger)).jar)).toBeNull();

    const { res, jar } = await googleRoundTrip(owner);
    expect(res.headers.get("location")).toBe(GOOGLE_RETURN_URL);
    expect((await sessionUser(jar))?.id).toBe(squatId);
    expect(await accountsFor(squatId)).toEqual([
      { providerId: "credential", accountId: squatId },
      { providerId: "google", accountId: GOOGLE_SUB },
    ]);
  });

  it("keeps the Google identity of an already verified user", async () => {
    const first = await googleRoundTrip({ sub: GOOGLE_SUB, email: EMAIL });
    const id = (await sessionUser(first.jar)).id;

    await resetPassword();

    expect(await accountsFor(id)).toEqual([
      { providerId: "credential", accountId: id },
      { providerId: "google", accountId: GOOGLE_SUB },
    ]);
    const { jar } = await googleRoundTrip({ sub: GOOGLE_SUB, email: EMAIL });
    expect((await sessionUser(jar))?.id).toBe(id);
  });
});

describe("Google sign-up with an email Google has not verified", () => {
  it("is refused before any user row is written", async () => {
    const { res, jar } = await googleRoundTrip({
      sub: STRANGER_SUB,
      email: EMAIL,
      emailVerified: false,
    });

    expect(res.status).toBe(302);
    expect(await sessionUser(jar)).toBeNull();
    expect(await userRow()).toBeNull();
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM account`).first("n")).toBe(0);
  });

  it("sends the browser back into the app with the reason", async () => {
    const { res } = await googleRoundTrip({
      sub: STRANGER_SUB,
      email: EMAIL,
      emailVerified: false,
    });

    expect(landing(res)).toEqual({
      path: "/",
      auth: "google",
      error: "OAUTH_EMAIL_NOT_VERIFIED",
    });
  });
});

describe("Google sign-in that must keep working", { timeout: PASSWORD_TEST_TIMEOUT_MS }, () => {
  it("creates a new verified user on first sign-in", async () => {
    const { res, jar } = await googleRoundTrip({ sub: GOOGLE_SUB, email: EMAIL });

    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(GOOGLE_RETURN_URL);
    const user = await sessionUser(jar);
    expect(user?.email).toBe(EMAIL);
    expect(user?.emailVerified).toBe(true);
    expect(await accountsFor(user.id)).toEqual([{ providerId: "google", accountId: GOOGLE_SUB }]);
  });

  it("signs a returning Google user back in", async () => {
    const first = await googleRoundTrip({ sub: GOOGLE_SUB, email: EMAIL });
    const id = (await sessionUser(first.jar)).id;

    const { res, jar } = await googleRoundTrip({ sub: GOOGLE_SUB, email: EMAIL });

    expect(res.headers.get("location")).toBe(GOOGLE_RETURN_URL);
    expect((await sessionUser(jar))?.id).toBe(id);
    expect(await accountsFor(id)).toHaveLength(1);
  });

  it("links Google into an existing verified password account", async () => {
    const owner = await signUpWithPassword();
    await env.DB.prepare(`UPDATE "user" SET "emailVerified" = 1 WHERE id = ?`).bind(owner.id).run();

    const { res, jar } = await googleRoundTrip({ sub: GOOGLE_SUB, email: EMAIL });

    expect(res.headers.get("location")).toBe(GOOGLE_RETURN_URL);
    expect((await sessionUser(jar))?.id).toBe(owner.id);
    expect(await accountsFor(owner.id)).toEqual([
      { providerId: "credential", accountId: owner.id },
      { providerId: "google", accountId: GOOGLE_SUB },
    ]);
  });

  it("still lets the password owner sign in after a refused link", async () => {
    await signUpWithPassword();
    await googleRoundTrip({ sub: GOOGLE_SUB, email: EMAIL });

    const { res } = await signInWithPassword();
    expect(res.status).toBe(200);
  });
});

describe("getAuthInstance isolate cache, BETTER_AUTH_URL, and trustedOrigins", () => {
  afterEach(() => {
    _resetAuthCache();
    _setTestUserId(null);
  });

  it("reuses one cached instance across requests with the same bindings and secrets", () => {
    _resetAuthCache();
    const first = getAuthInstance({ ...authEnv });
    const second = getAuthInstance({ ...authEnv });
    expect(second).toBe(first);
  });

  it("rebuilds the cached instance when DB, BETTER_AUTH_SECRET, or BETTER_AUTH_URL changes", () => {
    _resetAuthCache();
    const base = getAuthInstance({ ...authEnv });

    const diffSecret = getAuthInstance({ ...authEnv, BETTER_AUTH_SECRET: "different-secret-0123456789abcdef" });
    expect(diffSecret).not.toBe(base);

    const diffUrl = getAuthInstance({ ...authEnv, BETTER_AUTH_URL: "https://arithmeticracer.com" });
    expect(diffUrl).not.toBe(diffSecret);

    const fakeDb = { batch: () => {}, exec: () => {}, prepare: () => {} };
    const diffDb = getAuthInstance({ ...authEnv, BETTER_AUTH_URL: "https://arithmeticracer.com", DB: fakeDb });
    expect(diffDb).not.toBe(diffUrl);
  });

  it("rebuilds the cached instance when RESEND_API_KEY or EMAIL_FROM changes", () => {
    _resetAuthCache();
    const base = getAuthInstance({ ...authEnv });

    const diffKey = getAuthInstance({ ...authEnv, RESEND_API_KEY: "different-resend-key" });
    expect(diffKey).not.toBe(base);

    const diffFrom = getAuthInstance({
      ...authEnv,
      RESEND_API_KEY: "different-resend-key",
      EMAIL_FROM: "Arithmetic Racer <custom@arithmeticracer.com>",
    });
    expect(diffFrom).not.toBe(diffKey);
  });

  it("does not corrupt the cached instance when auth construction throws for a new env", () => {
    _resetAuthCache();
    const valid = getAuthInstance({ ...authEnv });
    const failingEnv = { ...authEnv, BETTER_AUTH_SECRET: "other-secret-0123456789abcdef" };
    const failingFactory = () => {
      throw new Error("auth init failed");
    };

    expect(() => getAuthInstance(failingEnv, failingFactory)).toThrow("auth init failed");
    expect(() => getAuthInstance(failingEnv, failingFactory)).toThrow("auth init failed");
    expect(getAuthInstance({ ...authEnv })).toBe(valid);
  });

  it("emits no Better Auth Base URL warning on cold-start session lookup when BETTER_AUTH_URL is set", async () => {
    _resetAuthCache();
    _setTestUserId(null);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const prodEnv = { ...authEnv, BETTER_AUTH_URL: "https://arithmeticracer.com" };
      const user = await readSessionUser(new Request("https://arithmeticracer.com/api/me"), prodEnv);
      expect(user).toBeNull();
      const baseUrlWarnings = warn.mock.calls.filter((args) =>
        args.some((arg) => String(arg).includes("Base URL could not be determined")),
      );
      expect(baseUrlWarnings).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  it("trusts only production origins in production and rejects preview, localhost, and untrusted origins", async () => {
    const prodAuth = getAuth({ ...authEnv, BETTER_AUTH_URL: "https://arithmeticracer.com" });
    const ctx = await prodAuth.$context;

    expect(ctx.isTrustedOrigin("https://arithmeticracer.com")).toBe(true);
    expect(ctx.isTrustedOrigin("https://arithmetic-racer.albertwxu.workers.dev")).toBe(true);
    expect(ctx.isTrustedOrigin("https://arithmetic-racer-preview.albertwxu.workers.dev")).toBe(false);
    expect(ctx.isTrustedOrigin("http://localhost")).toBe(false);
    expect(ctx.isTrustedOrigin("http://localhost:8787")).toBe(false);
    expect(ctx.isTrustedOrigin("https://evil.example")).toBe(false);
  });

  it("trusts only the preview origin in preview and rejects production, localhost, and untrusted origins", async () => {
    const previewAuth = getAuth({
      ...authEnv,
      BETTER_AUTH_URL: "https://arithmetic-racer-preview.albertwxu.workers.dev",
    });
    const ctx = await previewAuth.$context;

    expect(ctx.isTrustedOrigin("https://arithmetic-racer-preview.albertwxu.workers.dev")).toBe(true);
    expect(ctx.isTrustedOrigin("https://arithmeticracer.com")).toBe(false);
    expect(ctx.isTrustedOrigin("https://arithmetic-racer.albertwxu.workers.dev")).toBe(false);
    expect(ctx.isTrustedOrigin("http://localhost")).toBe(false);
    expect(ctx.isTrustedOrigin("http://localhost:8787")).toBe(false);
    expect(ctx.isTrustedOrigin("https://evil.example")).toBe(false);
  });

  it("trusts only localhost origins when BETTER_AUTH_URL is localhost or unset", async () => {
    const localAuth = getAuth({ ...authEnv, BETTER_AUTH_URL: "http://localhost:8787" });
    const localCtx = await localAuth.$context;
    expect(localCtx.isTrustedOrigin("http://localhost:8787")).toBe(true);
    expect(localCtx.isTrustedOrigin("http://localhost")).toBe(true);
    expect(localCtx.isTrustedOrigin("http://127.0.0.1:8787")).toBe(true);
    expect(localCtx.isTrustedOrigin("https://arithmeticracer.com")).toBe(false);
    expect(localCtx.isTrustedOrigin("https://arithmetic-racer.albertwxu.workers.dev")).toBe(false);
    expect(localCtx.isTrustedOrigin("https://arithmetic-racer-preview.albertwxu.workers.dev")).toBe(false);
    expect(localCtx.isTrustedOrigin("https://evil.example")).toBe(false);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const unsetAuth = getAuth({ ...authEnv, BETTER_AUTH_URL: undefined });
      const unsetCtx = await unsetAuth.$context;
      expect(unsetCtx.isTrustedOrigin("http://localhost:8787")).toBe(true);
      expect(unsetCtx.isTrustedOrigin("https://arithmeticracer.com")).toBe(false);
      expect(unsetCtx.isTrustedOrigin("https://arithmetic-racer-preview.albertwxu.workers.dev")).toBe(false);
      expect(unsetCtx.isTrustedOrigin("https://evil.example")).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  it("maps a racing UNIQUE constraint violation on user.username during email signup to 409 CONFLICT", async () => {
    const first = await auth.handler(
      new Request(`${ORIGIN}/api/auth/sign-up/email`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: ORIGIN, "cf-connecting-ip": testClientIp },
        body: JSON.stringify({
          email: "first-racer@example.test",
          password: "Password123!",
          name: "RacedSignup",
          username: "RacedSignup",
        }),
      })
    );
    expect(first.status).toBe(200);

    // Simulate a concurrent signup whose pre-check SELECT in user.create.before
    // ran before the winning insert committed, so the INSERT hits SQLite's real
    // UNIQUE constraint on user.username.
    let skippedPreCheck = false;
    const racingEnv = {
      ...authEnv,
      DB: {
        batch: (...args) => env.DB.batch(...args),
        exec: (...args) => env.DB.exec(...args),
        prepare(sql) {
          const stmt = env.DB.prepare(sql);
          if (!skippedPreCheck && /SELECT id FROM "user" WHERE LOWER\(username\)/i.test(sql)) {
            skippedPreCheck = true;
            return {
              bind(...args) {
                stmt.bind(...args);
                return { first: async () => null };
              },
            };
          }
          return stmt;
        },
      },
    };

    const racingAuth = getAuth(racingEnv);
    const res = await racingAuth.handler(
      new Request(`${ORIGIN}/api/auth/sign-up/email`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: ORIGIN, "cf-connecting-ip": testClientIp },
        body: JSON.stringify({
          email: "second-racer@example.test",
          password: "Password123!",
          name: "RacedSignup",
          username: "RacedSignup",
        }),
      })
    );

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.code).toBe("USERNAME_IS_ALREADY_TAKEN");
  }, PASSWORD_TEST_TIMEOUT_MS);

  it("fails closed when BETTER_AUTH_SECRET is missing or shorter than 32 characters (ar-sec §1.3)", () => {
    expect(() => getAuth({ ...authEnv, BETTER_AUTH_SECRET: undefined })).toThrow(/BETTER_AUTH_SECRET/);
    expect(() => getAuth({ ...authEnv, BETTER_AUTH_SECRET: "" })).toThrow(/BETTER_AUTH_SECRET/);
    expect(() => getAuth({ ...authEnv, BETTER_AUTH_SECRET: "short-secret-31-chars-012345678" })).toThrow(
      /BETTER_AUTH_SECRET/,
    );
  });

  it("enables better-auth rate limiting explicitly and enforces 429 on cf-connecting-ip (ar-sec §1.2)", async () => {
    const rateLimitedAuth = getAuth(authEnv);
    const ctx = await rateLimitedAuth.$context;
    expect(ctx.rateLimit.enabled).toBe(true);

    // /sign-in/email carries better-auth's built-in 3 req / 10s special rule.
    // Sending 4 requests from the same cf-connecting-ip must trigger 429 even
    // when NODE_ENV is undefined in workerd.
    const statuses = [];
    for (let i = 0; i < 4; i++) {
      const res = await rateLimitedAuth.handler(
        new Request(`${ORIGIN}/api/auth/sign-in/email`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: ORIGIN,
            "cf-connecting-ip": "203.0.113.42",
          },
          body: JSON.stringify({ email: "nobody@example.com", password: "wrong-password" }),
        }),
      );
      statuses.push(res.status);
    }
    expect(statuses[3]).toBe(429);
  }, PASSWORD_TEST_TIMEOUT_MS);
});
