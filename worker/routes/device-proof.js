// POST /api/device-proof handler.
//
// Issues or refreshes the HttpOnly `ar_device_bind` cookie tying this browser
// to its `device_id`, and returns a short-lived `claimProof` bound to both the
// `device_id` and that cookie's `bindId`. Refuses with 403 if the `device_id`
// already has recorded races in D1 and the request lacks a valid binding cookie
// for it, so learning another browser's `device_id` cannot mint a proof.

import {
  CLAIM_PROOF_TTL_MS,
  canBindDevice,
  formatDeviceBindSetCookie,
  issueDeviceBindCookieValue,
  issueDeviceClaimProof,
} from "../device-proof.js";
import { MAX_DEVICE_ID_LENGTH } from "../race-result-store.js";

export async function handleDeviceProof(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "invalid_body" }, { status: 400 });
  }

  const deviceId = body && typeof body === "object" ? body.deviceId : undefined;
  if (typeof deviceId !== "string" || deviceId.length === 0 || deviceId.length > MAX_DEVICE_ID_LENGTH) {
    return Response.json({ error: "invalid_device_id" }, { status: 400 });
  }

  const { allowed, existing } = await canBindDevice(env, request, deviceId);
  if (!allowed) {
    return Response.json({ error: "device_proof_denied" }, { status: 403 });
  }

  try {
    const { value, bindId } = await issueDeviceBindCookieValue(
      env,
      deviceId,
      existing ? { bindId: existing.bindId } : undefined,
    );
    const claimProof = await issueDeviceClaimProof(env, deviceId, bindId);
    const headers = new Headers({
      "cache-control": "no-store",
      "set-cookie": formatDeviceBindSetCookie(value, request),
    });
    return Response.json(
      { claimProof, expiresInMs: CLAIM_PROOF_TTL_MS },
      { status: 200, headers },
    );
  } catch {
    return Response.json({ error: "proof_unavailable" }, { status: 503 });
  }
}
