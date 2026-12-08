// Client Turnstile verification lifecycle. Runs under node:test with
// mock.timers, which is why the lifecycle lives in a module with no DOM in it.
//
// One trap inherited from the other runner tests: tick(ms) fires only the
// timers already due when it is called, so a repeating interval has to be
// walked in steps no larger than its period.

import { test, describe, mock } from 'node:test';
import assert from 'node:assert/strict';

import {
  createCaptchaSession,
  verdictMessage,
  VERDICT_GRACE_MS,
  NOTICE_MS,
} from './captcha-session.js';

const SITE_KEY = '1x00000000000000000000AA';

function makeSession({ remainingMs = 60000 } = {}) {
  const sent = [];
  const views = [];
  const session = createCaptchaSession({
    send: (msg) => sent.push(msg),
    onChange: (v) => views.push(v),
  });
  return {
    session,
    sent,
    views,
    last: () => views[views.length - 1],
    offer: (over = {}) => session.receive({
      type: 'captcha',
      provider: 'turnstile',
      siteKey: SITE_KEY,
      challengeId: 'chal-1',
      action: 'race-verify',
      remainingMs,
      ...over,
    }),
  };
}

function withTimers(fn) {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  try {
    fn();
  } finally {
    mock.timers.reset();
  }
}

/** Walk a repeating interval forward one period at a time. */
function advance(ms, step = 1000) {
  for (let left = ms; left > 0; left -= step) mock.timers.tick(Math.min(step, left));
}

describe('captcha session (Turnstile)', () => {
  test('an offer with no race in progress still opens the challenge', () => {
    withTimers(() => {
      const h = makeSession({ remainingMs: 45000 });
      assert.equal(h.session.active, false);

      assert.equal(h.offer(), true);

      assert.equal(h.session.active, true);
      assert.equal(h.last().siteKey, SITE_KEY);
      assert.equal(h.last().challengeId, 'chal-1');
      assert.equal(h.last().verifying, true);
      assert.equal(h.last().secondsLeft, 45);
    });
  });

  test('a re-offer shows what is left of the original budget, not a fresh one', () => {
    withTimers(() => {
      const h = makeSession({ remainingMs: 12000 });
      h.offer();
      advance(9000);
      assert.equal(h.last().secondsLeft, 3);

      // Same challenge, re-offered on a new socket with the remainder.
      h.offer({ remainingMs: 2500 });

      assert.equal(h.last().secondsLeft, 3);
      advance(2000);
      assert.equal(h.last().secondsLeft, 1);
    });
  });

  test('submitting a Turnstile token sends captcha-token once and enters Checking', () => {
    withTimers(() => {
      const h = makeSession();
      h.offer();

      assert.equal(h.session.submitToken('  '), false);
      assert.equal(h.session.submitToken('ts-token-abc'), true);

      assert.deepEqual(h.sent, [{ type: 'captcha-token', token: 'ts-token-abc' }]);
      assert.equal(h.last().status, 'Checking…');
      assert.equal(h.last().verifying, false);
      assert.equal(h.last().secondsLeft, null);
      // Duplicate token submissions are ignored while server verifies.
      assert.equal(h.session.submitToken('ts-token-2'), false);
      assert.equal(h.sent.length, 1);
    });
  });

  test('the server verdict settles the banner, then clears it', () => {
    withTimers(() => {
      const h = makeSession();
      h.offer();
      h.session.receive({ type: 'captcha-result', verified: true });

      assert.equal(h.session.active, false);
      assert.equal(h.last().message, 'Verified — your race counts.');

      mock.timers.tick(NOTICE_MS);
      assert.equal(h.last(), null);
    });
  });

  test('an unsolicited captcha_unconfigured verdict still surfaces its notice', () => {
    withTimers(() => {
      const h = makeSession();
      assert.equal(h.session.receive({
        type: 'captcha-result', verified: false, reason: 'captcha_unconfigured',
      }), true);

      assert.match(h.last().message, /temporarily unavailable/);
      mock.timers.tick(NOTICE_MS);
      assert.equal(h.last(), null);
    });
  });

  test('a verdict that never arrives settles as unconfirmed, claiming nothing', () => {
    withTimers(() => {
      const h = makeSession({ remainingMs: 12000 });
      h.offer();
      h.session.submitToken('ts-token-abc');
      assert.equal(h.session.active, true);

      advance(12000 + VERDICT_GRACE_MS);

      assert.equal(h.session.active, false);
      assert.equal(h.last().message, 'Verification couldn\'t be confirmed for this race.');
      assert.equal(h.last().verifying, false);
      assert.equal(h.session.submitToken('ts-token-2'), false);
    });
  });

  test('a late verdict after a self-settle changes nothing', () => {
    withTimers(() => {
      const h = makeSession({ remainingMs: 5000 });
      h.offer();
      advance(5000 + VERDICT_GRACE_MS);
      const settledAt = h.views.length;

      h.session.receive({ type: 'captcha-result', verified: false, reason: 'captcha_timeout' });

      assert.equal(h.views.length, settledAt);
      assert.equal(h.session.active, false);
    });
  });

  test('destroy stops the clock', () => {
    withTimers(() => {
      const h = makeSession({ remainingMs: 3000 });
      h.offer();
      h.session.destroy();
      const after = h.views.length;

      advance(3000 + VERDICT_GRACE_MS + NOTICE_MS);

      assert.equal(h.views.length, after);
    });
  });
});

describe('verdict wording', () => {
  test('distinguishes timeout, failure, supersede, unconfigured, and pass', () => {
    assert.match(verdictMessage({ verified: false, reason: 'captcha_timeout' }), /timed out/);
    assert.match(verdictMessage({ verified: false, reason: 'captcha_failed' }), /failed/);
    const superseded = verdictMessage({ verified: false, reason: 'captcha_superseded' });
    assert.match(superseded, /new race started/);
    assert.doesNotMatch(superseded, /failed|timed out/);
    assert.match(verdictMessage({ verified: false, reason: 'captcha_unconfigured' }), /temporarily unavailable/);
    assert.match(verdictMessage({ verified: true }), /counts/);
  });

  test('a pass on a finish the room still will not count does not promise that it counts', () => {
    const msg = verdictMessage({ verified: true, counts: false, reason: 'impossibly_fast' });
    assert.match(msg, /^Verified/);
    assert.match(msg, /won't appear on leaderboards/);
    assert.doesNotMatch(msg, /your race counts/);
  });
});
