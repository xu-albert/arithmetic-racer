// Structured error logging.
//
// Every call emits exactly one JSON line so Workers Observability can index
// the fields. Query by `kind` to find a class of failure without grepping
// free-form message text — `kind` is a closed vocabulary (see KINDS below),
// deliberately stable so saved queries and any future alerting keep working
// even when the surrounding message wording changes.
//
// The hard rule here: a logger must never throw. It runs inside catch blocks,
// so throwing would convert a handled error into an unhandled one and lose the
// original failure. Every input is treated as hostile.

/**
 * Closed vocabulary of log kinds. Documented rather than enforced — a typo'd
 * kind should still log rather than throw.
 */
export const KINDS = {
  RACE_RESULT_DB: "race_result_db",
  ROOM_MESSAGE: "room_message",
  ROOM_CLAIM_FAILED: "room_claim_failed",
  CLAIM_FAILED: "claim_failed",
  CLAIM_LOG_DB: "claim_log_db",
  WELCOME_EMAIL_FAILED: "welcome_email_failed",
  EMAIL_SEND_FAILED: "email_send_failed",
  LOBBY_RELEASE_FAILED: "lobby_release_failed",
  CONTACT_DB: "contact_db",
  CONTACT_SCHEMA_BEHIND: "contact_schema_behind",
  CONTACT_NOTIFY_FAILED: "contact_notify_failed",
  LEADERBOARD_SCHEMA_BEHIND: "leaderboard_schema_behind",
  LEADERBOARD_RATE_LIMITED: "leaderboard_rate_limited",
  RATE_LIMIT_UNAVAILABLE: "rate_limit_unavailable",
  RACE_RESULT_RATE_LIMITED: "race_result_rate_limited",
  APPLE_REVOKE_FAILED: "apple_revoke_failed",
  APPLE_REVOKE_SKIPPED: "apple_revoke_skipped",
  TURNSTILE_NOT_CONFIGURED: "turnstile_not_configured",
  TURNSTILE_VERIFY_FAILED: "turnstile_verify_failed",
};

/**
 * Reduce any thrown value to a plain, serializable shape.
 * `JSON.stringify(new Error("boom"))` is `"{}"` — name/message/stack are
 * non-enumerable — so Errors must be unpacked by hand or the payload is empty.
 */
function serializeErr(err) {
  if (err instanceof Error) {
    return { name: err.name, message: err.message, stack: err.stack };
  }
  if (err === null || err === undefined) {
    return { name: "NonError", message: String(err) };
  }
  // A getter on a plain object can throw; String() on a Symbol throws too.
  try {
    return { name: "NonError", message: String(err.message ?? err) };
  } catch {
    return { name: "NonError", message: "<unserializable>" };
  }
}

const SENSITIVE_CONTEXT_KEY = /^(device_?id|racer_?id|claim_?proof)$/i;

/**
 * Redact credential/secret fields (device_id, racerId, claimProof) before any
 * log line is serialized to Workers Observability (head_sampling_rate: 1).
 * Preserves circularity so the outer JSON.stringify catch still handles it
 * without throwing.
 */
function redactContext(value, seen = new WeakSet()) {
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => redactContext(item, seen));
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = SENSITIVE_CONTEXT_KEY.test(k) ? "[REDACTED]" : redactContext(v, seen);
  }
  return out;
}

function emit(level, kind, err, context) {
  const sink = level === "warn" ? console.warn : console.error;
  const serializedErr = serializeErr(err);
  let line;
  try {
    const safeContext = context === undefined || context === null ? {} : redactContext(context);
    line = JSON.stringify({ level, kind, err: serializedErr, context: safeContext });
  } catch {
    // Circular or otherwise unserializable context. Drop the context rather
    // than the whole log line — kind and err are the parts worth keeping.
    line = JSON.stringify({
      level,
      kind,
      err: serializedErr,
      context: {},
      context_error: "unserializable",
    });
  }
  sink(line);
}

/**
 * @param {string} kind One of KINDS.
 * @param {unknown} err The caught value.
 * @param {object} [context] Extra fields to index (ids, status codes).
 */
export function logError(kind, err, context) {
  emit("error", kind, err, context);
}

/** Same contract as logError, for recoverable/degraded paths. */
export function logWarn(kind, err, context) {
  emit("warn", kind, err, context);
}
