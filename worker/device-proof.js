// Server-minted, browser-bound proof for anonymous `device_id` ownership.
//
// `device_id` lives in localStorage, so possession of the raw UUID alone is not
// enough to read a device's stats or claim its anonymous race history into an
// account. Two domain-separated HMAC-SHA256 tokens (both derived via HKDF from
// BETTER_AUTH_SECRET, never the raw secret) close that gap:
//
//   1. `ar_device_bind` (HttpOnly, SameSite=Lax cookie, 7-day TTL matching
//      CLAIM_WINDOW_MS): binds a `device_id` to an opaque server-minted
//      `bindId` held only by this browser. Issued only when the browser already
//      holds a valid cookie for that `device_id` OR the `device_id` has no
//      recorded races in D1 yet — so an attacker who learns a victim's
//      `device_id` after they have raced cannot mint a binding cookie for it.
//   2. `claimProof` (short-lived 10-minute token returned by POST /api/device-proof):
//      binds `(deviceId, bindId)` for an imminent signup or first-username-set
//      claim. Both claim paths verify the token AND require the matching
//      `ar_device_bind` cookie on the same request.

import { MAX_DEVICE_ID_LENGTH } from "./race-result-store.js";

export const DEVICE_BIND_COOKIE = "ar_device_bind";
export const DEVICE_BIND_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const CLAIM_PROOF_TTL_MS = 10 * 60 * 1000;

const BIND_KEY_INFO = "arithmetic-racer/device-bind-cookie/v1";
const CLAIM_KEY_INFO = "arithmetic-racer/device-claim-proof/v1";
const MIN_SECRET_LENGTH = 16;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function base64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeBase64Url(value) {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((value.length + 3) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function isUsableDeviceId(value) {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_DEVICE_ID_LENGTH;
}

async function deriveKey(env, info) {
  const secret = env?.BETTER_AUTH_SECRET;
  if (typeof secret !== "string" || secret.length < MIN_SECRET_LENGTH) return null;
  const root = await crypto.subtle.importKey("raw", encoder.encode(secret), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: encoder.encode(info) },
    root,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign", "verify"],
  );
}

async function signToken(env, info, claims) {
  const key = await deriveKey(env, info);
  if (!key) throw new Error("device proof secret is not configured");
  const payload = base64Url(encoder.encode(JSON.stringify(claims)));
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(payload));
  return `v1.${payload}.${base64Url(new Uint8Array(signature))}`;
}

async function verifyToken(env, info, token) {
  if (typeof token !== "string") return null;
  const key = await deriveKey(env, info);
  if (!key) return null;
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return null;
  let payload;
  let signature;
  try {
    payload = JSON.parse(decoder.decode(decodeBase64Url(parts[1])));
    signature = decodeBase64Url(parts[2]);
  } catch {
    return null;
  }
  if (!payload || typeof payload !== "object") return null;
  let authentic;
  try {
    authentic = await crypto.subtle.verify("HMAC", key, signature, encoder.encode(parts[1]));
  } catch {
    return null;
  }
  return authentic ? payload : null;
}

/**
 * Extract a named cookie value from a Request's `Cookie` header.
 */
export function readCookie(request, name) {
  const header = request?.headers?.get?.("cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === name) {
      return part.slice(idx + 1).trim();
    }
  }
  return null;
}

/**
 * Mint a signed `ar_device_bind` cookie value binding `deviceId` to `bindId`.
 */
export async function issueDeviceBindCookieValue(
  env,
  deviceId,
  { bindId = crypto.randomUUID(), now = Date.now() } = {},
) {
  if (!isUsableDeviceId(deviceId)) {
    throw new Error("invalid deviceId");
  }
  const exp = now + DEVICE_BIND_TTL_MS;
  const value = await signToken(env, BIND_KEY_INFO, { deviceId, bindId, iat: now, exp });
  return { value, bindId, exp };
}

/**
 * Format a `Set-Cookie` header for `ar_device_bind`. Adds `Secure` whenever
 * the request arrived over HTTPS so local HTTP dev/test keeps working.
 */
export function formatDeviceBindSetCookie(value, request) {
  const maxAge = Math.floor(DEVICE_BIND_TTL_MS / 1000);
  let secure = false;
  try {
    secure = new URL(request.url).protocol === "https:";
  } catch {
    secure = false;
  }
  return `${DEVICE_BIND_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
}

/**
 * Verify the request's `ar_device_bind` cookie against `expectedDeviceId`.
 * Returns `{ deviceId, bindId, exp }` when valid and unexpired, else null.
 */
export async function verifyDeviceBindCookie(request, env, expectedDeviceId, { now = Date.now() } = {}) {
  if (!isUsableDeviceId(expectedDeviceId)) return null;
  const raw = readCookie(request, DEVICE_BIND_COOKIE);
  if (!raw) return null;
  const payload = await verifyToken(env, BIND_KEY_INFO, raw);
  if (
    !payload ||
    payload.deviceId !== expectedDeviceId ||
    typeof payload.bindId !== "string" ||
    payload.bindId.length === 0 ||
    !Number.isFinite(payload.exp) ||
    payload.exp <= now
  ) {
    return null;
  }
  return { deviceId: payload.deviceId, bindId: payload.bindId, exp: payload.exp };
}

/**
 * Mint a short-lived claim proof tied to both `deviceId` and the browser's `bindId`.
 */
export async function issueDeviceClaimProof(env, deviceId, bindId, { now = Date.now() } = {}) {
  if (!isUsableDeviceId(deviceId) || typeof bindId !== "string" || bindId.length === 0) {
    throw new Error("invalid device claim proof inputs");
  }
  const exp = now + CLAIM_PROOF_TTL_MS;
  return signToken(env, CLAIM_KEY_INFO, { deviceId, bindId, iat: now, exp });
}

/**
 * Verify both the short-lived `claimProof` AND the browser's `ar_device_bind`
 * cookie for `deviceId`, ensuring both carry the same `bindId` and are unexpired.
 */
export async function verifyDeviceClaimProof(request, env, { deviceId, claimProof, now = Date.now() }) {
  if (!isUsableDeviceId(deviceId) || typeof claimProof !== "string" || claimProof.length === 0) {
    return false;
  }
  const bind = await verifyDeviceBindCookie(request, env, deviceId, { now });
  if (!bind) return false;
  const payload = await verifyToken(env, CLAIM_KEY_INFO, claimProof);
  if (
    !payload ||
    payload.deviceId !== deviceId ||
    payload.bindId !== bind.bindId ||
    !Number.isFinite(payload.exp) ||
    payload.exp <= now
  ) {
    return false;
  }
  return true;
}

/**
 * Decide whether this request may receive a (re)issued `ar_device_bind` cookie
 * for `deviceId`:
 *   - Always allowed if the request already carries a valid binding cookie for `deviceId`.
 *   - Otherwise allowed ONLY if `deviceId` has no recorded races in D1 yet.
 *     Once a device has raced, an unbound browser cannot adopt its `device_id`.
 */
export async function canBindDevice(env, request, deviceId, { now = Date.now() } = {}) {
  if (!isUsableDeviceId(deviceId)) return { allowed: false, existing: null };
  const existing = await verifyDeviceBindCookie(request, env, deviceId, { now });
  if (existing) return { allowed: true, existing };
  if (!env?.DB) return { allowed: false, existing: null };
  const seen = await env.DB
    .prepare("SELECT 1 AS found FROM race_results WHERE device_id = ? LIMIT 1")
    .bind(deviceId)
    .first();
  return { allowed: !seen, existing: null };
}
