// Active-verification (Cloudflare Turnstile) helpers, kept pure so they run
// under node:test without the Workers runtime. The room DO wires these into
// the race finish flow; the constants and their evidence live in
// worker/plausibility.js.
//
// Replacing the old arithmetic captcha with Cloudflare Turnstile ensures the
// verification signal cannot be derived from the game's own problem strings
// while keeping instant local answer checking during the race.

import {
  CAPTCHA_TRIGGER_MS_PER_PROBLEM,
  CAPTCHA_TIMEOUT_MS,
} from '../worker/plausibility.js';
import { CANONICAL_RACE_LENGTH } from '../worker/race-constants.js';

export const TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
export const TURNSTILE_ACTION = 'race-verify';
export const MAX_TURNSTILE_TOKEN_LENGTH = 2048;
export const TURNSTILE_VERIFY_TIMEOUT_MS = 10_000;

/**
 * True when a finished race's sustained pace is at or faster than the
 * superhuman-pace trigger — see CAPTCHA_TRIGGER_MS_PER_PROBLEM for the number
 * and its evidence. Inclusive (`<=`) so hitting the exact threshold triggers.
 * Only meaningful for server-timed finishes (room races); a client-asserted
 * solo time must never earn a "verified" badge.
 *
 * Scoped to the standard race length and no other. The evidence behind the
 * threshold is a per-problem rate over a full ten-problem set, and ten is also
 * the only length a public board ranks (CANONICAL_RACE_LENGTH), so it is the
 * only length where beating the rate is worth anything.
 */
export function needsCaptchaTrigger(finishMs, problemsTotal) {
  return problemsTotal === CANONICAL_RACE_LENGTH
    && typeof finishMs === 'number' && Number.isFinite(finishMs) && finishMs >= 0
    && finishMs <= CANONICAL_RACE_LENGTH * CAPTCHA_TRIGGER_MS_PER_PROBLEM;
}

/** Per-challenge identifier passed to Turnstile as cData and idempotency_key. */
export function newChallengeId() {
  return crypto.randomUUID();
}

/** Absolute deadline for a challenge issued at `issuedAt`. */
export function captchaDeadline(issuedAt, timeoutMs = CAPTCHA_TIMEOUT_MS) {
  return issuedAt + timeoutMs;
}

/**
 * Read Turnstile credentials from Worker env. Returns null unless both the
 * public site key and server secret key are non-empty strings, so a partial
 * deployment fails closed rather than silently bypassing verification.
 */
export function turnstileConfig(env) {
  const siteKey = typeof env?.TURNSTILE_SITE_KEY === 'string' ? env.TURNSTILE_SITE_KEY.trim() : '';
  const secretKey = typeof env?.TURNSTILE_SECRET_KEY === 'string' ? env.TURNSTILE_SECRET_KEY.trim() : '';
  if (!siteKey || !secretKey) return null;
  return { siteKey, secretKey };
}

/**
 * Verify a client-submitted Cloudflare Turnstile token against Cloudflare's
 * siteverify API. Single-use by design on Cloudflare's side, further bound to
 * this challenge via `idempotency_key`, `action`, and `cdata` checks when
 * returned by siteverify.
 *
 * @param {object} opts
 * @param {string} opts.secretKey
 * @param {string} opts.token
 * @param {string} [opts.challengeId]
 * @param {string|null} [opts.remoteIp]
 * @param {string} [opts.expectedAction=TURNSTILE_ACTION]
 * @param {typeof fetch} [opts.fetchImpl=fetch]
 * @returns {Promise<{ok: boolean, errorCodes: string[], networkError?: boolean}>}
 */
export async function verifyTurnstileToken({
  secretKey,
  token,
  challengeId,
  remoteIp = null,
  expectedAction = TURNSTILE_ACTION,
  fetchImpl = fetch,
}) {
  if (typeof secretKey !== 'string' || !secretKey.trim()) {
    return { ok: false, errorCodes: ['missing-input-secret'] };
  }
  const trimmed = typeof token === 'string' ? token.trim() : '';
  if (!trimmed || trimmed.length > MAX_TURNSTILE_TOKEN_LENGTH) {
    return { ok: false, errorCodes: ['invalid-input-response'] };
  }

  const body = {
    secret: secretKey.trim(),
    response: trimmed,
    ...(remoteIp ? { remoteip: remoteIp } : {}),
    ...(challengeId ? { idempotency_key: challengeId } : {}),
  };

  let res;
  try {
    res = await fetchImpl(TURNSTILE_VERIFY_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(TURNSTILE_VERIFY_TIMEOUT_MS)
        : undefined,
    });
  } catch {
    return { ok: false, errorCodes: ['siteverify-network-error'], networkError: true };
  }

  if (!res?.ok) {
    return { ok: false, errorCodes: [`siteverify-http-${res?.status ?? 'unknown'}`], networkError: true };
  }

  let data;
  try {
    data = await res.json();
  } catch {
    return { ok: false, errorCodes: ['siteverify-invalid-json'], networkError: true };
  }

  if (!data || data.success !== true) {
    const errorCodes = Array.isArray(data?.['error-codes']) ? data['error-codes'] : ['verification-failed'];
    return { ok: false, errorCodes };
  }

  if (expectedAction && typeof data.action === 'string' && data.action && data.action !== expectedAction) {
    return { ok: false, errorCodes: ['action-mismatch'] };
  }

  if (challengeId && typeof data.cdata === 'string' && data.cdata && data.cdata !== challengeId) {
    return { ok: false, errorCodes: ['cdata-mismatch'] };
  }

  return { ok: true, errorCodes: [] };
}
