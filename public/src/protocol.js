// Shared client/server wire protocol version contract.
//
// Sits under `public/src/` because `public/` is served statically with no build
// step, so both browser modules and the bundled Worker/DO server can import
// the same integer constants and compatibility predicates.
//
// Mobile backwards-compatibility invariant: existing native clients
// (`arithmetic-racer-mobile`) speak the current room `hello` message without
// sending `protocolVersion`. A missing/null `protocolVersion` on `hello` is
// therefore always treated as compatible (legacy/v1) so native clients are
// never broken. Only an explicitly sent incompatible `protocolVersion` (or a
// server announcing a newer `minProtocolVersion`) triggers a mismatch and the
// browser's reload prompt.

/** Current room WebSocket wire protocol version (explicit integer). */
export const PROTOCOL_VERSION = 1;

/**
 * Lowest explicit client `protocolVersion` this server still speaks.
 * Equal to `PROTOCOL_VERSION` when bumping for a breaking change, or lower
 * during a backwards-compatible transition window.
 */
export const MIN_PROTOCOL_VERSION = 1;

/** Error code sent by the server when an explicit client version is incompatible. */
export const PROTOCOL_MISMATCH_CODE = 'PROTOCOL_MISMATCH';

/**
 * Server-side compatibility check for `hello.protocolVersion`.
 *
 * Missing (`undefined` / `null`) is treated as compatible (legacy/v1) so
 * native mobile clients that do not yet send `protocolVersion` keep working.
 * Any explicitly provided value must be an integer within `[minVersion, maxVersion]`.
 *
 * @param {unknown} clientVersion
 * @param {object} [opts]
 * @param {number} [opts.minVersion=MIN_PROTOCOL_VERSION]
 * @param {number} [opts.maxVersion=PROTOCOL_VERSION]
 * @returns {boolean}
 */
export function isClientProtocolCompatible(
  clientVersion,
  { minVersion = MIN_PROTOCOL_VERSION, maxVersion = PROTOCOL_VERSION } = {},
) {
  if (clientVersion == null) return true;
  if (!Number.isInteger(clientVersion)) return false;
  return clientVersion >= minVersion && clientVersion <= maxVersion;
}

/**
 * Client-side check for whether an incoming server frame indicates this tab
 * is running an incompatible protocol version and must reload.
 *
 * Triggers on:
 * - `{ type: 'error', code: 'PROTOCOL_MISMATCH' }` from the server.
 * - `state` or `hello-ack` frames announcing a server `minProtocolVersion`
 *   greater than `clientVersion`, or a `protocolVersion` below `clientVersion`
 *   (e.g. rollback), or a `protocolVersion !== clientVersion` when no
 *   `minProtocolVersion` range is advertised.
 *
 * Missing version fields on server frames are treated as compatible so an
 * updated client connecting to a rolling/older server never reload-loops.
 *
 * @param {object} msg
 * @param {number} [clientVersion=PROTOCOL_VERSION]
 * @returns {{ mismatch: boolean, serverVersion: number|null, minServerVersion: number|null, message: string|null }}
 */
export function checkServerProtocolMessage(msg, clientVersion = PROTOCOL_VERSION) {
  if (!msg || typeof msg !== 'object') {
    return { mismatch: false, serverVersion: null, minServerVersion: null, message: null };
  }

  if (msg.type === 'error' && msg.code === PROTOCOL_MISMATCH_CODE) {
    return {
      mismatch: true,
      serverVersion: Number.isInteger(msg.protocolVersion) ? msg.protocolVersion : null,
      minServerVersion: Number.isInteger(msg.minProtocolVersion) ? msg.minProtocolVersion : null,
      message: typeof msg.message === 'string' && msg.message.trim() ? msg.message.trim() : null,
    };
  }

  if (msg.type === 'state' || msg.type === 'hello-ack') {
    const serverVersion = Number.isInteger(msg.protocolVersion)
      ? msg.protocolVersion
      : (Number.isInteger(msg.state?.protocolVersion) ? msg.state.protocolVersion : null);
    const minServerVersion = Number.isInteger(msg.minProtocolVersion)
      ? msg.minProtocolVersion
      : (Number.isInteger(msg.state?.minProtocolVersion) ? msg.state.minProtocolVersion : null);

    if (minServerVersion != null && clientVersion < minServerVersion) {
      return { mismatch: true, serverVersion, minServerVersion, message: null };
    }
    if (serverVersion != null && minServerVersion == null && serverVersion !== clientVersion) {
      return { mismatch: true, serverVersion, minServerVersion: null, message: null };
    }
    if (serverVersion != null && clientVersion > serverVersion) {
      return { mismatch: true, serverVersion, minServerVersion, message: null };
    }
  }

  return { mismatch: false, serverVersion: null, minServerVersion: null, message: null };
}

/**
 * One-shot handler for protocol version mismatches, mirroring `createExpiryLatch`
 * in room-expiry.js.
 *
 * Closes the room socket *before* invoking `onMismatch` so PartySocket cannot
 * reconnect-loop against an incompatible server, and latches so subsequent
 * mismatched frames (e.g. both an incompatible `state` and `PROTOCOL_MISMATCH`
 * error) trigger the reload prompt only once.
 *
 * @param {object} opts
 * @param {function} opts.close - close the room socket
 * @param {function} [opts.onMismatch] - invoked once with the check result
 * @param {number} [opts.clientVersion=PROTOCOL_VERSION]
 * @returns {(msg: object) => boolean} true when the message was a mismatch
 */
export function createProtocolMismatchLatch({ close, onMismatch, clientVersion = PROTOCOL_VERSION }) {
  let handled = false;
  return function handle(msg) {
    const result = checkServerProtocolMessage(msg, clientVersion);
    if (!result.mismatch) return false;
    if (handled) return true;
    handled = true;
    close();
    onMismatch?.(result);
    return true;
  };
}
