// Client half of the superhuman-pace Cloudflare Turnstile verification
// (server/captcha.js).
//
// Pure: no DOM and no socket. It takes the room's two verification messages in
// and calls back with what should be on screen, which is what lets the banner
// live above every screen instead of inside the race — a challenge outlives the
// race screen and has to survive a reload onto the room lobby.
//
// The server is the only verifier. This tracks nothing but the active
// challenge parameters and how long is left, and it never decides an outcome:
// the one verdict it can produce on its own says exactly that it could not get
// one.

// How long past the deadline to keep waiting before giving up on a verdict, so
// a message already in flight still wins.
export const VERDICT_GRACE_MS = 2000;

// How long a settled notice stays up before it clears itself.
export const NOTICE_MS = 2500;

const UNCONFIRMED = 'Verification couldn\'t be confirmed for this race.';

/** What the player is told about a verdict the server sent. */
export function verdictMessage({ verified, counts, reason }) {
  // `counts: false` is a pass on a finish the passive bounds still reject.
  if (verified && counts === false) return 'Verified — but that finish was too fast to count, so it won\'t appear on leaderboards.';
  if (verified) return 'Verified — your race counts.';
  if (reason === 'captcha_timeout') return 'Verification timed out — this race won\'t appear on leaderboards.';
  if (reason === 'captcha_superseded') {
    return 'A new race started before you finished verifying — the last race won\'t appear on leaderboards.';
  }
  if (reason === 'captcha_unconfigured') {
    return 'Human verification is temporarily unavailable — this race won\'t appear on leaderboards.';
  }
  return 'Verification failed — this race won\'t appear on leaderboards.';
}

/**
 * @param {object} opts
 * @param {(msg: object) => void} opts.send      - room client send
 * @param {(view: object|null) => void} opts.onChange - null means "show nothing"
 */
export function createCaptchaSession({ send, onChange }) {
  let challenge = null; // { siteKey, challengeId, action, endsAt, submitted }
  let tick = null;
  let notice = null;

  function stopTick() {
    if (tick != null) { clearInterval(tick); tick = null; }
  }

  function stopNotice() {
    if (notice != null) { clearTimeout(notice); notice = null; }
  }

  function view() {
    const msLeft = challenge.endsAt - Date.now();
    return {
      title: 'That pace was superhuman — complete a quick human check to verify your race.',
      status: challenge.submitted ? 'Checking…' : null,
      siteKey: challenge.siteKey,
      challengeId: challenge.challengeId,
      action: challenge.action,
      secondsLeft: challenge.submitted || msLeft <= 0 ? null : Math.ceil(msLeft / 1000),
      message: null,
      verifying: !challenge.submitted,
    };
  }

  // First settle wins. A verdict that lands after the client gave up must not
  // re-open anything, and neither must a second verdict.
  function settle(message) {
    if (!challenge) return;
    challenge = null;
    stopTick();
    onChange({
      title: null,
      status: null,
      siteKey: null,
      challengeId: null,
      action: null,
      secondsLeft: null,
      message,
      verifying: false,
    });
    notice = setTimeout(() => { notice = null; onChange(null); }, NOTICE_MS);
  }

  function onTick() {
    if (!challenge) return;
    if (Date.now() - challenge.endsAt >= VERDICT_GRACE_MS) {
      settle(UNCONFIRMED);
      return;
    }
    onChange(view());
  }

  return {
    /**
     * Feed this every room message; it ignores the ones that are not its own.
     * A `captcha` message is equally an opening offer and a re-offer after a
     * reconnect or a reload — `remainingMs` is what is left of the original
     * budget either way, so both are handled by starting from what arrived.
     */
    receive(msg) {
      if (msg?.type === 'captcha' && msg.provider === 'turnstile' && typeof msg.siteKey === 'string') {
        stopNotice();
        stopTick();
        challenge = {
          siteKey: msg.siteKey,
          challengeId: msg.challengeId ?? null,
          action: msg.action ?? 'race-verify',
          endsAt: Date.now() + msg.remainingMs,
          submitted: false,
        };
        onChange(view());
        tick = setInterval(onTick, 1000);
        return true;
      }
      if (msg?.type === 'captcha-result') {
        // An unconfigured server fails closed without sending a Turnstile
        // offer first; surface that notice. Late verdicts after a self-settle
        // are ignored by settle().
        if (!challenge && msg.reason === 'captcha_unconfigured') {
          stopNotice();
          onChange({
            title: null,
            status: null,
            siteKey: null,
            challengeId: null,
            action: null,
            secondsLeft: null,
            message: verdictMessage(msg),
            verifying: false,
          });
          notice = setTimeout(() => { notice = null; onChange(null); }, NOTICE_MS);
          return true;
        }
        settle(verdictMessage(msg));
        return true;
      }
      return false;
    },

    /** Send a Turnstile token to the server, which verifies it. Ignored when idle or already sent. */
    submitToken(token) {
      if (!challenge || challenge.submitted) return false;
      const trimmed = typeof token === 'string' ? token.trim() : '';
      if (!trimmed) return false;
      send({ type: 'captcha-token', token: trimmed });
      challenge.submitted = true;
      onChange(view());
      return true;
    },

    get active() { return challenge !== null; },

    destroy() {
      stopTick();
      stopNotice();
      challenge = null;
    },
  };
}
