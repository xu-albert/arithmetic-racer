// better-auth configuration for the arithmetic-racer Worker.
//
// Exports:
//   getAuth(env)                       — returns a fresh configured better-auth instance.
//   getAuthInstance(env)               — returns the shared per-isolate better-auth
//                                        instance used by server/server.js and
//                                        worker/session.js (rebuilds if auth-relevant
//                                        env bindings/secrets change).
//   runClaim(env, userId, deviceId, { source })
//                                      — attributes recent anonymous race results
//                                        (CLAIM_WINDOW_MS) to a now-registered
//                                        user and logs the claim to
//                                        history_claims. Used both by the
//                                        signup hook (email/password) and by the
//                                        OAuth-username-set flow (the integrator
//                                        invokes this from POST /api/me/username
//                                        on first-username-set when deviceId is in
//                                        the body).
//
// Required / optional env vars (declared in wrangler.jsonc / .dev.vars):
//   GOOGLE_CLIENT_ID         — Google OAuth client id
//   GOOGLE_CLIENT_SECRET     — Google OAuth client secret
//   APPLE_CLIENT_ID          — optional Sign in with Apple Services ID / client id
//   APPLE_CLIENT_SECRET      — optional Sign in with Apple client secret JWT
//                              (enables web OAuth and refresh-token revocation
//                              on account deletion)
//   APPLE_APP_BUNDLE_ID      — optional iOS bundle id for native idToken
//                              audience verification (e.g. "com.arithmeticracer.app")
//   RESEND_API_KEY           — Resend API key (optional — email no-ops without it)
//   EMAIL_FROM               — optional sender override (defaults to
//                              "Arithmetic Racer <noreply@arithmeticracer.com>")
//   BETTER_AUTH_SECRET       — random 32+ byte secret used by better-auth; also
//                              the root of the room admission-pass key
//                              (server/admission-pass.js), so private rooms
//                              and Quick Match answer 503 without it
//   BETTER_AUTH_URL          — canonical origin for auth callbacks, cookies,
//                              and trustedOrigins; set in wrangler.jsonc for
//                              prod/preview and overridden to
//                              http://localhost:8787 in .dev.vars for local
//                              wrangler dev
//
// D1 binding (declared in wrangler.jsonc):
//   env.DB                   — the project's D1 database
//
// ---------------------------------------------------------------------------
// Better-auth 1.6.9 API NOTES (deviations from the brief's pseudocode):
//
// 1. D1 ADAPTER: there is no `database: { provider: "sqlite", d1: env.DB }`
//    syntax. The kysely-adapter auto-detects a D1 binding (it sniffs for the
//    `batch`/`exec`/`prepare` triple) and wraps it in a D1SqliteDialect.
//    So we pass the binding directly: `database: env.DB`.
//
// 2. HOOKS SHAPE: at the top level, `hooks.before` and `hooks.after` are
//    SINGLE `AuthMiddleware` functions, NOT arrays of `{ matcher, handler }`.
//    The `{ matcher, handler }` array shape is plugin-only
//    (see `to-auth-endpoints.mjs::getHooks`). For per-route logic from
//    user-level config we either:
//      a) inspect `ctx.path` inside a single `hooks.after`, or
//      b) use `databaseHooks.user.create.{before,after}` which scopes
//         naturally to user creation and exposes the endpoint context as the
//         second argument.
//    We use `databaseHooks.user.create.before` for username validation
//    and the unverified-OAuth-email refusal (so we reject before the DB
//    insert), `databaseHooks.user.create.after` for claim + welcome email,
//    `databaseHooks.account.create.before` to refuse linking into an
//    unverified user, and a single `hooks.after` that names those refusals
//    on better-auth's error redirect.
//
// 3. PASSWORD-RESET ROUTES (verified against
//    node_modules/better-auth/dist/api/routes/password.mjs in v1.6.9):
//      - POST /api/auth/request-password-reset   (NOT /forget-password)
//      - POST /api/auth/reset-password           (body: { token, newPassword })
//
//    The reset confirmation page (public/reset-password.html) POSTs to
//    /api/auth/reset-password.
//
// 4. ADDITIONAL FIELDS: `user.additionalFields.username` works as documented.
//    With `input: true` (the default), the field is read from sign-up body
//    and persisted on user creation; we then validate it in the create hook.

import { betterAuth } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { bearer } from "better-auth/plugins";
import { sendResetEmail, sendWelcomeEmail } from "./email.js";
import { validateUsernameSync } from "./username-validator.js";
import { logError, logWarn, KINDS } from "./logger.js";
import { MAX_DEVICE_ID_LENGTH } from "./race-result-store.js";
import { verifyDeviceClaimProof } from "./device-proof.js";

export const MIN_AUTH_SECRET_LENGTH = 32;

// The error codes a refused OAuth sign-in reaches the client with. The
// client's mapAuthError (public/src/auth.js) turns each into the explanation.
const LINK_REFUSED = "ACCOUNT_LINK_REQUIRES_VERIFIED_EMAIL";
const SIGNUP_REFUSED = "OAUTH_EMAIL_NOT_VERIFIED";

const PROD_ORIGIN = "https://arithmeticracer.com";
const PROD_WORKERS_DEV_ORIGIN = "https://arithmetic-racer.albertwxu.workers.dev";
const APPLE_ORIGIN = "https://appleid.apple.com";
const APPLE_REVOKE_URL = "https://appleid.apple.com/auth/revoke";
const APPLE_REVOKE_TIMEOUT_MS = 5_000;

function trimmedEnv(value) {
  return typeof value === "string" ? value.trim() : "";
}

function isLocalhostUrl(value) {
  try {
    const { hostname } = new URL(value);
    return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
  } catch {
    return false;
  }
}

function buildTrustedOrigins(baseURL, { includeAppleOrigin = false } = {}) {
  const origins = new Set();
  if (typeof baseURL === "string" && baseURL) {
    try {
      const origin = new URL(baseURL).origin;
      origins.add(origin);
      if (origin === PROD_ORIGIN) {
        origins.add(PROD_WORKERS_DEV_ORIGIN);
      }
    } catch {
      // Ignore malformed URLs; better-auth validates baseURL itself.
    }
  }
  // Allow local dev / vitest origins only when BETTER_AUTH_URL is unset or
  // explicitly points to localhost, so deployed environments never trust loopback origins.
  if (!baseURL || isLocalhostUrl(baseURL)) {
    origins.add("http://localhost");
    origins.add("http://localhost:*");
    origins.add("http://127.0.0.1");
    origins.add("http://127.0.0.1:*");
  }
  // Sign in with Apple web OAuth delivers its callback via cross-site form_post
  // from appleid.apple.com; only trust that origin when Apple web OAuth is configured.
  if (includeAppleOrigin) {
    origins.add(APPLE_ORIGIN);
  }
  return [...origins];
}

let _cachedAuth = null;
let _cachedEnv = null;

function sameAuthEnv(a, b) {
  return (
    a.DB === b.DB
    && a.BETTER_AUTH_SECRET === b.BETTER_AUTH_SECRET
    && a.BETTER_AUTH_URL === b.BETTER_AUTH_URL
    && a.GOOGLE_CLIENT_ID === b.GOOGLE_CLIENT_ID
    && a.GOOGLE_CLIENT_SECRET === b.GOOGLE_CLIENT_SECRET
    && a.APPLE_CLIENT_ID === b.APPLE_CLIENT_ID
    && a.APPLE_CLIENT_SECRET === b.APPLE_CLIENT_SECRET
    && a.APPLE_APP_BUNDLE_ID === b.APPLE_APP_BUNDLE_ID
    && a.RESEND_API_KEY === b.RESEND_API_KEY
    && a.EMAIL_FROM === b.EMAIL_FROM
  );
}

function snapshotAuthEnv(env) {
  return {
    DB: env.DB,
    BETTER_AUTH_SECRET: env.BETTER_AUTH_SECRET,
    BETTER_AUTH_URL: env.BETTER_AUTH_URL,
    GOOGLE_CLIENT_ID: env.GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET: env.GOOGLE_CLIENT_SECRET,
    APPLE_CLIENT_ID: env.APPLE_CLIENT_ID,
    APPLE_CLIENT_SECRET: env.APPLE_CLIENT_SECRET,
    APPLE_APP_BUNDLE_ID: env.APPLE_APP_BUNDLE_ID,
    RESEND_API_KEY: env.RESEND_API_KEY,
    EMAIL_FROM: env.EMAIL_FROM,
  };
}

/**
 * Shared per-isolate better-auth instance. better-auth construction (kysely,
 * dialect detection, plugin wiring) is non-trivial, so both `server/server.js`
 * and `worker/session.js` share one cached instance per cold start instead of
 * building two separate ones. Invalidates automatically if any auth-relevant
 * binding or secret changes (e.g. across tests with synthetic `env`).
 *
 * @param {object} env  Cloudflare Worker bindings + secrets
 * @param {(env: object) => ReturnType<typeof betterAuth>} [buildAuth=getAuth]
 * @returns {ReturnType<typeof betterAuth>}
 */
export function getAuthInstance(env, buildAuth = getAuth) {
  if (_cachedAuth && _cachedEnv && sameAuthEnv(_cachedEnv, env)) {
    return _cachedAuth;
  }
  const nextEnv = snapshotAuthEnv(env);
  const auth = buildAuth(env);
  _cachedEnv = nextEnv;
  _cachedAuth = auth;
  return auth;
}

/** Test seam: clear the shared per-isolate auth cache. */
export function _resetAuthCache() {
  _cachedAuth = null;
  _cachedEnv = null;
}

/**
 * Build the auth instance against the Worker's D1 binding and env secrets.
 * The integrator imports `getAuth(env)` (or `getAuthInstance(env)` for the
 * shared per-isolate cache) and uses `auth.handler(request)`.
 *
 * @param {object} env  Cloudflare Worker bindings + secrets
 * @returns {ReturnType<typeof betterAuth>}
 */
export function getAuth(env) {
  // Fail closed when BETTER_AUTH_SECRET is missing or too short: NODE_ENV is
  // undefined in workerd, so better-auth's own production check never fires
  // and it would otherwise fall back to a public default signing secret.
  const secret = env?.BETTER_AUTH_SECRET;
  if (typeof secret !== "string" || secret.length < MIN_AUTH_SECRET_LENGTH) {
    throw new Error(`BETTER_AUTH_SECRET must be configured and at least ${MIN_AUTH_SECRET_LENGTH} characters`);
  }

  // Requests whose OAuth sign-in a create hook refused, mapped to the reason,
  // so the after hook can name the reason better-auth's own error redirect drops.
  const refusals = new WeakMap();

  function refuse(ctx, code, message) {
    if (ctx?.request) refusals.set(ctx.request, code);
    throw new APIError("FORBIDDEN", { message, code });
  }

  const appleClientId = trimmedEnv(env.APPLE_CLIENT_ID);
  const appleClientSecret = trimmedEnv(env.APPLE_CLIENT_SECRET);
  const appleAppBundleId = trimmedEnv(env.APPLE_APP_BUNDLE_ID);
  const hasAppleWeb = Boolean(appleClientId && appleClientSecret);
  const hasApple = Boolean(appleClientId && (appleClientSecret || appleAppBundleId));

  const socialProviders = {
    google: {
      clientId: env.GOOGLE_CLIENT_ID,
      clientSecret: env.GOOGLE_CLIENT_SECRET,
    },
    ...(hasApple
      ? {
          apple: {
            clientId: appleClientId,
            ...(appleClientSecret ? { clientSecret: appleClientSecret } : {}),
            ...(appleAppBundleId ? { appBundleIdentifier: appleAppBundleId } : {}),
          },
        }
      : {}),
  };

  return betterAuth({
    // The kysely-adapter auto-detects a Cloudflare D1 binding (objects with
    // `batch`, `exec`, and `prepare`) and uses its built-in D1SqliteDialect.
    database: env.DB,

    secret,

    // Set via wrangler.jsonc vars for prod and preview (and overridden in
    // .dev.vars for local wrangler dev) so non-`/api/auth/*` session lookups
    // never log a cold-start "Base URL could not be determined" warning.
    baseURL: env.BETTER_AUTH_URL,

    trustedOrigins: buildTrustedOrigins(env.BETTER_AUTH_URL, { includeAppleOrigin: hasAppleWeb }),

    // NODE_ENV is undefined in workerd, which leaves better-auth's built-in
    // rate limiter off by default. Enable it explicitly and key it on
    // Cloudflare's trusted client IP header (grouped by /64 for IPv6) rather
    // than spoofable x-forwarded-for.
    advanced: {
      ipAddress: {
        ipAddressHeaders: ["cf-connecting-ip"],
        ipv6Subnet: 64,
      },
    },
    rateLimit: {
      enabled: true,
    },

    // Enables Authorization: Bearer <token> alongside cookies for native mobile
    // HTTP and WebSocket upgrades, while emitting `set-auth-token` on sign-in
    // and sign-up responses. Cookie-authenticated browser requests keep strict
    // Origin / trustedOrigins CSRF checks unchanged.
    plugins: [bearer()],

    emailAndPassword: {
      enabled: true,
      autoSignIn: true,
      // Resend wrapper handles the "no API key" path internally with a warn.
      sendResetPassword: async ({ user, url }) => {
        await sendResetEmail(env, { to: user.email, resetUrl: url });
      },
      // Only whoever reads the address can use a reset link, so a completed
      // reset is the proof of ownership sign-up never asked for. It is what
      // lets the owner of a squatted address take it back: the reset verifies
      // the email (opening Google sign-in to this account) and ends every
      // session, the squatter's included. On a user that was still unverified
      // it also detaches every OAuth identity, since each was attached without
      // that proof and would otherwise keep signing its holder in; the owner
      // can link Google again afterwards.
      onPasswordReset: async ({ user }) => {
        await env.DB.batch([
          env.DB
            .prepare(
              `DELETE FROM account
                WHERE "userId" = ?1 AND "providerId" != 'credential'
                  AND (SELECT "emailVerified" FROM "user" WHERE id = ?1) = 0`,
            )
            .bind(user.id),
          env.DB
            .prepare(`UPDATE "user" SET "emailVerified" = 1 WHERE id = ?`)
            .bind(user.id),
        ]);
      },
      revokeSessionsOnPasswordReset: true,
    },

    socialProviders,

    user: {
      additionalFields: {
        // Sourced from the sign-up body; better-auth writes it to the user
        // row on create. OAuth users won't have a username at first; the
        // username modal POSTs to /api/me/username later (Agent C's route).
        username: {
          type: "string",
          required: false,
          unique: true,
        },
      },
      // Self-service account deletion (POST /api/auth/delete-user) for App
      // Store Guideline 5.1.1(v) and Google Play account-deletion compliance.
      // Works for both cookie-authenticated web sessions and Bearer-authenticated
      // mobile sessions.
      deleteUser: {
        enabled: true,
        beforeDelete: async (user) => {
          await revokeAppleTokensForUser(env, user.id);
          await cleanupUserReferences(env, user.id);
        },
      },
    },

    databaseHooks: {
      user: {
        create: {
          // Validate before insert. For OAuth signups, ctx.body has no
          // `username` field — we let those through (the user will set
          // username later via the modal + /api/me/username).
          //
          // An OAuth signup must come with an email its provider verified, or
          // a stranger's Google identity could hold someone else's address.
          // It has to be refused here, before the insert: D1 has no
          // transactions, so a later refusal would leave the user row behind.
          // Password sign-up is exempt; the address's owner can always reset
          // that password away.
          before: async (user, ctx) => {
            if (!user.emailVerified && ctx?.path !== "/sign-up/email") {
              refuse(ctx, SIGNUP_REFUSED, "oauth_email_not_verified");
            }

            const incoming = ctx?.body?.username;
            if (typeof incoming === "string" && incoming.length > 0) {
              const v = validateUsernameSync(incoming);
              if (!v.valid) {
                // Map validator reasons to error codes Agent F's auth.js can
                // surface in the inline form errors. APIError → 400 BAD_REQUEST.
                throw new APIError("BAD_REQUEST", {
                  message: `username_${v.reason}`,
                  code: `USERNAME_${v.reason.toUpperCase()}`,
                });
              }
              // Uniqueness check (case-insensitive). Without this the DB's
              // UNIQUE constraint would fire and surface as a generic 500;
              // we want a specific code so the modal can render
              // "That display name is already taken." inline.
              const collision = await env.DB
                .prepare(`SELECT id FROM "user" WHERE LOWER(username) = LOWER(?)`)
                .bind(incoming)
                .first();
              if (collision) {
                throw new APIError("CONFLICT", {
                  message: "username_taken",
                  code: "USERNAME_IS_ALREADY_TAKEN",
                });
              }
            }
            // Don't mutate the data — return void so better-auth uses the
            // original (with `username` already in additionalUserFields).
          },

          // After the user row exists, run claim + welcome email — but ONLY
          // for the email/password signup path, not OAuth. We detect this by
          // looking at the endpoint path. For OAuth, the integrator wires the
          // claim into POST /api/me/username on first-username-set.
          after: async (user, ctx) => {
            const path = ctx?.path;
            if (path !== "/sign-up/email") return;

            const deviceId = ctx?.body?.deviceId;
            const claimProof = ctx?.body?.claimProof;
            if (deviceId && claimProof) {
              try {
                const verified = await verifyDeviceClaimProof(ctx?.request, env, { deviceId, claimProof });
                if (verified) {
                  await runClaim(env, user.id, deviceId, { source: "signup" });
                }
              } catch (err) {
                // Don't fail signup if claim has a hiccup; log and move on.
                logError(KINDS.CLAIM_FAILED, err, { trigger: "signup", userId: user.id });
              }
            }
            try {
              await sendWelcomeEmail(env, { to: user.email });
            } catch (err) {
              logError(KINDS.WELCOME_EMAIL_FAILED, err, { userId: user.id });
            }
          },
        },
      },
      account: {
        create: {
          before: async (account, ctx) => {
            if (!(await linksIntoUnverifiedUser(env, account))) return;
            refuse(ctx, LINK_REFUSED, "account_link_requires_verified_email");
          },
        },
      },
    },

    hooks: {
      // better-auth reports OAuth link/signup refusals generically on its error
      // redirect (`error=account_not_linked` from 1.7's requireLocalEmailVerified
      // check, or `unable_to_link_account` from our create hooks). Name the real
      // reason instead so the client can tell the user what to do.
      //
      // On /sign-up/email, two concurrent signups with the same username can
      // both pass the SELECT pre-check in user.create.before before the second
      // INSERT hits SQLite's UNIQUE constraint. better-auth swallows the D1
      // error and turns it into 422 FAILED_TO_CREATE_USER; check whether the
      // requested username now exists and map that race to 409 CONFLICT so the
      // signup form can show "That display name is already taken." inline.
      after: createAuthMiddleware(async (ctx) => {
        if (ctx.path === "/sign-up/email") {
          const returned = ctx.context.returned;
          const incoming = ctx.body?.username;
          const returnedCode = returned?.body?.code ?? returned?.code;
          if (
            returnedCode === "FAILED_TO_CREATE_USER" &&
            typeof incoming === "string" &&
            incoming.length > 0
          ) {
            const collision = await env.DB
              .prepare(`SELECT id FROM "user" WHERE LOWER(username) = LOWER(?)`)
              .bind(incoming)
              .first();
            if (collision) {
              // Return a Response directly: better-auth's dispatch keeps the
              // original 422 status when an after-hook throws a new APIError,
              // whereas a Response preserves 409 CONFLICT verbatim.
              return Response.json(
                { message: "username_taken", code: "USERNAME_IS_ALREADY_TAKEN" },
                { status: 409 },
              );
            }
          }
        }
        const location = ctx.context.responseHeaders?.get("location");
        if (!location) return;
        const url = new URL(location, ctx.context.baseURL);
        const code =
          refusals.get(ctx.request) ??
          (url.searchParams.get("error") === "account_not_linked" ? LINK_REFUSED : null);
        if (!code) return;
        url.searchParams.set("error", code);
        throw ctx.redirect(url.href);
      }),
    },
  });
}

/**
 * Whether creating this account would attach an OAuth identity to an existing
 * user whose email was never verified — the join the account hook refuses.
 *
 * better-auth 1.6.9 signs a Google user in by email: if a user row already has
 * that address, it links the Google account into it and marks the email
 * verified (`handleOAuthUserInfo` in oauth2/link-account.mjs), trusting only
 * Google's claim and never the local row's. Nothing verifies email on sign-up,
 * so anyone can register a password account under someone else's address,
 * wait for the owner to sign in with Google, and keep a password that opens
 * the owner's account. 1.7 closes this upstream with
 * `accountLinking.requireLocalEmailVerified` (default on); 1.6.9 has no such
 * setting, and `disableImplicitLinking` would also refuse verified users.
 *
 * The hook's throw is the refusal: the link sits in a try/catch that returns
 * "unable to link account" before the emailVerified update or any session is
 * created. Returning `false` from the hook would not do — 1.6.9 ignores a null
 * link and signs in anyway.
 *
 * Credential accounts (email sign-up, password reset) are not a join. Neither
 * is `createOAuthUser` minting a new user with its first account: the user
 * create hook only lets that user in with a verified email.
 * The only way into a squatted address is a password reset, which verifies it
 * (`onPasswordReset` above).
 */
async function linksIntoUnverifiedUser(env, account) {
  if (account.providerId === "credential") return false;

  const target = await env.DB
    .prepare(`SELECT "emailVerified" AS verified FROM "user" WHERE id = ?`)
    .bind(account.userId)
    .first();
  return !target?.verified;
}

/**
 * Best-effort revocation of stored Sign in with Apple refresh tokens before
 * the user's `account` rows are deleted (App Store Guideline 5.1.1(v)).
 *
 * Never blocks account deletion: when Apple credentials are absent (dev/test
 * or deploys without Sign in with Apple) or Apple's revoke endpoint errors, we
 * log and let deletion proceed.
 */
async function revokeAppleTokensForUser(env, userId) {
  const { results } = await env.DB
    .prepare(
      `SELECT "refreshToken" FROM account
        WHERE "userId" = ? AND "providerId" = 'apple' AND "refreshToken" IS NOT NULL`,
    )
    .bind(userId)
    .all();

  const tokens = (results ?? [])
    .map((row) => row.refreshToken)
    .filter((token) => typeof token === "string" && token.length > 0);
  if (tokens.length === 0) return;

  const clientId = trimmedEnv(env.APPLE_CLIENT_ID);
  const clientSecret = trimmedEnv(env.APPLE_CLIENT_SECRET);
  if (!clientId || !clientSecret) {
    logWarn(KINDS.APPLE_REVOKE_SKIPPED, new Error("Apple credentials not configured"), {
      userId,
      tokenCount: tokens.length,
    });
    return;
  }

  for (const token of tokens) {
    try {
      const body = new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        token,
        token_type_hint: "refresh_token",
      });
      const res = await fetch(APPLE_REVOKE_URL, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: body.toString(),
        signal: AbortSignal.timeout(APPLE_REVOKE_TIMEOUT_MS),
      });
      try {
        if (!res.ok) {
          logError(KINDS.APPLE_REVOKE_FAILED, new Error(`Apple revoke returned ${res.status}`), {
            userId,
            status: res.status,
          });
        }
      } finally {
        await res.body?.cancel().catch(() => {});
      }
    } catch (err) {
      logError(KINDS.APPLE_REVOKE_FAILED, err, { userId });
    }
  }
}

/**
 * Explicitly unlink/purge user-scoped rows outside Better Auth's core tables
 * before `"user"` is deleted.
 *
 * `race_results`, `contact_messages`, and `history_claims` declare
 * `REFERENCES "user"(id) ON DELETE SET NULL`, preserving anonymous aggregate
 * history, contact/deletion triage records, and claim audit logs with the
 * account id stripped (matching public/privacy.html). Running the UPDATEs
 * explicitly in one D1 batch guarantees zero orphaned `user_id` values even if
 * a connection runs with `PRAGMA foreign_keys = OFF`, and avoids FK errors on
 * the subsequent `"user"` delete.
 *
 * Outstanding verification rows carrying `value = userId` (e.g. password-reset
 * tokens) have no FK and are purged in the same batch.
 */
async function cleanupUserReferences(env, userId) {
  await env.DB.batch([
    env.DB.prepare(`UPDATE race_results SET user_id = NULL WHERE user_id = ?`).bind(userId),
    env.DB.prepare(`UPDATE contact_messages SET user_id = NULL WHERE user_id = ?`).bind(userId),
    env.DB.prepare(`UPDATE history_claims SET user_id = NULL WHERE user_id = ?`).bind(userId),
    env.DB.prepare(`DELETE FROM verification WHERE value = ?`).bind(userId),
  ]);
}

/**
 * How far back the anonymous-history claim reaches: races played more than
 * this long before the claim stay anonymous.
 *
 * The claim's only proof of ownership is the deviceId, which is not a secret
 * in any useful sense — it sits in localStorage, and anyone who gets it (a
 * shared or borrowed computer, a copied value) can present it at signup. There
 * is no anonymous-side credential to check instead, so the claim cannot be made
 * safe, only smaller: the window caps what a stranger holding the id can take
 * to the last week of play, and leaves a long-lived device's older history
 * alone.
 *
 * Seven days because the claim exists for one moment — someone who has been
 * playing signs up to keep what they have been doing. That is the same sitting
 * or the same few days, and a week still covers a weekend of play followed by
 * a signup on the Monday. `played_at` is stamped by the server
 * (worker/race-result-store.js), so a client cannot backdate a row into it.
 */
export const CLAIM_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Attribute recent anonymous race results to a registered user, and record
 * that it happened.
 *
 * Only rows inside CLAIM_WINDOW_MS are claimed. Every call that gets as far as
 * the database writes one `history_claims` row (who, which device, how many
 * rows moved, how many were left behind as too old, when) in the same batch as
 * the UPDATE, so the claim and its record commit or fail together.
 *
 * Idempotent: rows that already have a non-null user_id are left alone.
 * Safe to call multiple times; each call is logged.
 *
 * Used by:
 *   - the email/password signup hook (above), via the deviceId in the body
 *   - the integrator, from POST /api/me/username on first-username-set,
 *     to handle the OAuth signup case
 *
 * @param {{ DB: D1Database }} env
 * @param {string} userId
 * @param {string|undefined} deviceId
 * @param {{ source: 'signup' | 'first_username_set', now?: number }} opts
 */
export async function runClaim(env, userId, deviceId, { source, now = Date.now() } = {}) {
  if (typeof deviceId !== "string" || !deviceId || deviceId.length > MAX_DEVICE_ID_LENGTH || !userId) {
    return { claimed: 0 };
  }
  const [update] = await env.DB.batch([
    env.DB
      .prepare(
        `UPDATE race_results SET user_id = ?1
          WHERE user_id IS NULL AND device_id = ?2 AND played_at >= ?3`,
      )
      .bind(userId, deviceId, now - CLAIM_WINDOW_MS),
    // changes() is the UPDATE above: a batch runs its statements in order, in
    // one transaction, on one connection. What is still anonymous on the device
    // after the UPDATE is exactly what the window left behind.
    env.DB
      .prepare(
        `INSERT INTO history_claims
           (id, user_id, device_id, source, claimed, left_unclaimed, created_at)
         VALUES (?1, ?2, ?3, ?4, changes(),
                 (SELECT COUNT(*) FROM race_results WHERE user_id IS NULL AND device_id = ?3),
                 ?5)`,
      )
      .bind(crypto.randomUUID(), userId, deviceId, source, now),
  ]);
  // D1's run() returns { meta: { changes } }. We surface the count for callers
  // that want to log it (e.g. the integrator).
  return { claimed: update?.meta?.changes ?? 0 };
}
