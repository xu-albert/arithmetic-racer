import { test, describe, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { attachCaptchaUI } from './captcha-ui.js';

function makeFakeEl(tag = 'div') {
  const classes = new Set();
  const attrs = new Map();
  const el = {
    tag,
    id: '',
    children: [],
    get className() { return [...classes].join(' '); },
    set className(v) {
      classes.clear();
      for (const c of String(v).split(/\s+/).filter(Boolean)) classes.add(c);
    },
    textContent: '',
    removed: false,
    classList: {
      add: (...cs) => cs.forEach((c) => classes.add(c)),
      remove: (...cs) => cs.forEach((c) => classes.delete(c)),
      contains: (c) => classes.has(c),
    },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
    append(...kids) { el.children.push(...kids); },
    appendChild(kid) { el.children.push(kid); return kid; },
    remove() { el.removed = true; },
  };
  return el;
}

describe('attachCaptchaUI with Cloudflare Turnstile', () => {
  let body;

  function installEnv() {
    body = makeFakeEl('body');
    globalThis.document = {
      body,
      head: makeFakeEl('head'),
      createElement: (tag) => makeFakeEl(tag),
    };
    globalThis.window = {};
  }

  function makeClient() {
    const listeners = new Set();
    const sent = [];
    return {
      sent,
      on: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
      send: (msg) => sent.push(msg),
      receive: (msg) => { for (const fn of [...listeners]) fn(msg); },
    };
  }

  beforeEach(() => {
    installEnv();
    mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 10_000 });
  });

  afterEach(() => {
    mock.timers.reset();
    delete globalThis.document;
    delete globalThis.window;
  });

  test('mounts Turnstile widget on offer, submits token on callback, and removes widget on settle', async () => {
    const client = makeClient();
    const rendered = [];
    const removed = [];
    const fakeTurnstile = {
      render(container, opts) {
        rendered.push({ container, opts });
        return 'widget-1';
      },
      remove(id) {
        removed.push(id);
      },
    };
    const cleanup = attachCaptchaUI({
      client,
      loadTurnstile: async () => fakeTurnstile,
    });

    const banner = body.children[0];
    assert.equal(banner.id, 'captcha-banner');
    assert.equal(banner.classList.contains('hidden'), true);
    const widgetEl = banner.children.find((c) => c.className.includes('captcha-widget'));
    const statusEl = banner.children.find((c) => c.className === 'captcha-status');

    client.receive({
      type: 'captcha',
      provider: 'turnstile',
      siteKey: '1x00000000000000000000AA',
      challengeId: 'chal-42',
      action: 'race-verify',
      remainingMs: 60_000,
    });
    await Promise.resolve();

    assert.equal(banner.classList.contains('hidden'), false);
    assert.equal(widgetEl.classList.contains('hidden'), false);
    assert.equal(rendered.length, 1);
    assert.equal(rendered[0].container, widgetEl);
    assert.equal(rendered[0].opts.sitekey, '1x00000000000000000000AA');
    assert.equal(rendered[0].opts.action, 'race-verify');
    assert.equal(rendered[0].opts.cData, 'chal-42');

    // Completing Turnstile invokes callback with a token.
    rendered[0].opts.callback('turnstile-tok-xyz');

    assert.deepEqual(client.sent, [{ type: 'captcha-token', token: 'turnstile-tok-xyz' }]);
    assert.equal(widgetEl.classList.contains('hidden'), true);
    assert.equal(statusEl.textContent, 'Checking…');
    assert.deepEqual(removed, ['widget-1']);

    // Server confirms pass.
    client.receive({ type: 'captcha-result', verified: true });
    assert.equal(banner.children.find((c) => c.className === 'captcha-text').textContent, 'Verified — your race counts.');

    cleanup();
    assert.equal(banner.removed, true);
  });

  test('shows helpful message when Turnstile script fails to load', async () => {
    const client = makeClient();
    const cleanup = attachCaptchaUI({
      client,
      loadTurnstile: async () => { throw new Error('blocked'); },
    });

    const banner = body.children[0];
    const statusEl = banner.children.find((c) => c.className === 'captcha-status');

    client.receive({
      type: 'captcha',
      provider: 'turnstile',
      siteKey: '1x00000000000000000000AA',
      challengeId: 'chal-99',
      action: 'race-verify',
      remainingMs: 60_000,
    });
    await Promise.resolve();
    await Promise.resolve();

    assert.match(statusEl.textContent, /Couldn't load the human check/);
    cleanup();
  });
});
