// Pure-helper tests for the Cloudflare Turnstile active-verification flow.
// Runs under node:test — no Workers runtime needed. The room-integration half
// of the behavior lives in server/room-captcha.test.js (vitest).

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  CAPTCHA_TRIGGER_MS_PER_PROBLEM,
  CAPTCHA_TIMEOUT_MS,
} from '../worker/plausibility.js';
import {
  needsCaptchaTrigger,
  newChallengeId,
  captchaDeadline,
  turnstileConfig,
  verifyTurnstileToken,
  TURNSTILE_VERIFY_URL,
  TURNSTILE_ACTION,
  MAX_TURNSTILE_TOKEN_LENGTH,
} from './captcha.js';

describe('needsCaptchaTrigger', () => {
  test('triggers inclusively at and below the per-problem bound, closing the >=5000ms bypass', () => {
    const threshold = 10 * CAPTCHA_TRIGGER_MS_PER_PROBLEM;
    assert.ok(threshold >= 5000, 'threshold covers the old 5000ms boundary');
    // Old 5000ms (120 PPM) boundary and exact new threshold both trigger.
    assert.equal(needsCaptchaTrigger(5000, 10), true);
    assert.equal(needsCaptchaTrigger(threshold - 1, 10), true);
    assert.equal(needsCaptchaTrigger(threshold, 10), true);
    assert.equal(needsCaptchaTrigger(threshold + 1, 10), false);
    // Normal human pace (8s / 75 PPM) does not trigger.
    assert.equal(needsCaptchaTrigger(8000, 10), false);
  });

  test('fires only for the standard 10-problem race length', () => {
    assert.equal(needsCaptchaTrigger(5 * CAPTCHA_TRIGGER_MS_PER_PROBLEM, 5), false);
    assert.equal(needsCaptchaTrigger(1, 5), false);
    assert.equal(needsCaptchaTrigger(1, 20), false);
    assert.equal(needsCaptchaTrigger(1, 50), false);
    assert.equal(needsCaptchaTrigger(1, 10), true);
  });

  test('ignores junk and degenerate races', () => {
    for (const bad of [null, undefined, NaN, Infinity, '5000', -1]) {
      assert.equal(needsCaptchaTrigger(bad, 10), false, String(bad));
    }
    assert.equal(needsCaptchaTrigger(1000, 0), false);
    assert.equal(needsCaptchaTrigger(1000, -5), false);
  });
});

describe('challenge helpers and config', () => {
  test('captchaDeadline adds CAPTCHA_TIMEOUT_MS by default', () => {
    assert.equal(captchaDeadline(1000), 1000 + CAPTCHA_TIMEOUT_MS);
    assert.equal(captchaDeadline(1000, 5000), 6000);
  });

  test('newChallengeId produces distinct UUIDs', () => {
    const ids = new Set(Array.from({ length: 32 }, () => newChallengeId()));
    assert.equal(ids.size, 32);
    for (const id of ids) {
      assert.match(id, /^[0-9a-f-]{36}$/i);
    }
  });

  test('turnstileConfig requires both siteKey and secretKey', () => {
    assert.equal(turnstileConfig({}), null);
    assert.equal(turnstileConfig({ TURNSTILE_SITE_KEY: 'site' }), null);
    assert.equal(turnstileConfig({ TURNSTILE_SECRET_KEY: 'secret' }), null);
    assert.equal(turnstileConfig({ TURNSTILE_SITE_KEY: '  ', TURNSTILE_SECRET_KEY: 'secret' }), null);
    assert.deepEqual(
      turnstileConfig({ TURNSTILE_SITE_KEY: ' site-key ', TURNSTILE_SECRET_KEY: ' secret-key ' }),
      { siteKey: 'site-key', secretKey: 'secret-key' },
    );
  });
});

describe('verifyTurnstileToken', () => {
  test('POSTs token, secret, remoteip, and idempotency_key to Cloudflare siteverify and accepts matching response', async () => {
    let seenUrl = null;
    let seenInit = null;
    const fetchImpl = async (url, init) => {
      seenUrl = url;
      seenInit = init;
      return new Response(JSON.stringify({
        success: true,
        action: TURNSTILE_ACTION,
        cdata: 'chal-123',
        'error-codes': [],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    };

    const res = await verifyTurnstileToken({
      secretKey: 'sec-key',
      token: 'tok-abc',
      challengeId: 'chal-123',
      remoteIp: '203.0.113.5',
      fetchImpl,
    });

    assert.deepEqual(res, { ok: true, errorCodes: [] });
    assert.equal(seenUrl, TURNSTILE_VERIFY_URL);
    assert.equal(seenInit.method, 'POST');
    assert.deepEqual(JSON.parse(seenInit.body), {
      secret: 'sec-key',
      response: 'tok-abc',
      remoteip: '203.0.113.5',
      idempotency_key: 'chal-123',
    });
  });

  test('rejects blank or oversized tokens without calling fetch', async () => {
    let called = false;
    const fetchImpl = async () => { called = true; throw new Error('should not fetch'); };

    for (const bad of ['', '   ', null, 123, 'x'.repeat(MAX_TURNSTILE_TOKEN_LENGTH + 1)]) {
      const res = await verifyTurnstileToken({ secretKey: 'sec', token: bad, fetchImpl });
      assert.equal(res.ok, false);
    }
    assert.equal(called, false);
  });

  test('rejects siteverify success:false, action mismatch, and cdata mismatch', async () => {
    const failed = await verifyTurnstileToken({
      secretKey: 'sec',
      token: 'tok',
      fetchImpl: async () => new Response(JSON.stringify({
        success: false,
        'error-codes': ['invalid-input-response'],
      }), { status: 200 }),
    });
    assert.deepEqual(failed, { ok: false, errorCodes: ['invalid-input-response'] });

    const wrongAction = await verifyTurnstileToken({
      secretKey: 'sec',
      token: 'tok',
      challengeId: 'chal-1',
      fetchImpl: async () => new Response(JSON.stringify({
        success: true,
        action: 'contact-form',
        cdata: 'chal-1',
      }), { status: 200 }),
    });
    assert.deepEqual(wrongAction, { ok: false, errorCodes: ['action-mismatch'] });

    const wrongCdata = await verifyTurnstileToken({
      secretKey: 'sec',
      token: 'tok',
      challengeId: 'chal-1',
      fetchImpl: async () => new Response(JSON.stringify({
        success: true,
        action: TURNSTILE_ACTION,
        cdata: 'chal-other',
      }), { status: 200 }),
    });
    assert.deepEqual(wrongCdata, { ok: false, errorCodes: ['cdata-mismatch'] });
  });

  test('fails closed with networkError on fetch throw, non-200 HTTP, or invalid JSON', async () => {
    const threw = await verifyTurnstileToken({
      secretKey: 'sec',
      token: 'tok',
      fetchImpl: async () => { throw new Error('network down'); },
    });
    assert.equal(threw.ok, false);
    assert.equal(threw.networkError, true);

    const http500 = await verifyTurnstileToken({
      secretKey: 'sec',
      token: 'tok',
      fetchImpl: async () => new Response('err', { status: 502 }),
    });
    assert.equal(http500.ok, false);
    assert.equal(http500.networkError, true);

    const badJson = await verifyTurnstileToken({
      secretKey: 'sec',
      token: 'tok',
      fetchImpl: async () => new Response('not-json', { status: 200 }),
    });
    assert.equal(badJson.ok, false);
    assert.equal(badJson.networkError, true);
  });
});
