import { test, describe, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { attachCaptchaUI } from './captcha-ui.js';

function makeFakeEl(tag = 'div') {
  const classes = new Set();
  const attrs = new Map();
  const listeners = new Map();
  const el = {
    tag,
    id: '',
    children: [],
    dataset: {},
    className: '',
    value: '',
    type: '',
    inputMode: '',
    autocomplete: '',
    readOnly: false,
    disabled: false,
    textContent: '',
    focused: 0,
    removed: false,
    classList: {
      add: (...cs) => cs.forEach((c) => classes.add(c)),
      remove: (...cs) => cs.forEach((c) => classes.delete(c)),
      contains: (c) => classes.has(c),
      toggle: (c, on) => {
        const want = on === undefined ? !classes.has(c) : Boolean(on);
        if (want) classes.add(c);
        else classes.delete(c);
        return want;
      },
    },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
    hasAttribute(k) { return attrs.has(k); },
    removeAttribute(k) { attrs.delete(k); },
    append(...kids) { el.children.push(...kids); },
    appendChild(kid) { el.children.push(kid); return kid; },
    remove() { el.removed = true; },
    focus() { el.focused++; },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type, event = {}) {
      let prevented = false;
      const ev = {
        ...event,
        preventDefault() { prevented = true; },
        get defaultPrevented() { return prevented; },
      };
      for (const fn of [...(listeners.get(type) ?? [])]) fn(ev);
      return ev;
    },
  };
  return el;
}

describe('attachCaptchaUI with touch numeric keypad', () => {
  let body;

  function installEnv({ coarse }) {
    body = makeFakeEl('body');
    globalThis.document = {
      body,
      createElement: (tag) => makeFakeEl(tag),
    };
    globalThis.window = {
      matchMedia: () => ({
        matches: coarse,
        addEventListener: () => {},
        removeEventListener: () => {},
      }),
    };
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
    mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 10_000 });
  });

  afterEach(() => {
    mock.timers.reset();
    delete globalThis.document;
    delete globalThis.window;
  });

  test('lets a mobile touch player solve all 3 captcha problems via the custom keypad', () => {
    installEnv({ coarse: true });
    const client = makeClient();
    const cleanup = attachCaptchaUI({ client });

    const banner = body.children[0];
    assert.equal(banner.id, 'captcha-banner');
    const inputEl = banner.children.find((c) => c.className === 'captcha-input');
    const keypadEl = banner.children.find((c) => c.className.includes('captcha-keypad'));
    const keyBtn = (k) => keypadEl.children.find((b) => b.dataset.key === k);

    // Initially hidden and disabled, with touch soft-keyboard suppression active.
    assert.equal(keypadEl.classList.contains('hidden'), true);
    assert.equal(inputEl.inputMode, 'none');
    assert.equal(inputEl.readOnly, true);

    // Server offers a 3-problem verification challenge.
    client.receive({
      type: 'captcha',
      problems: [{ problem: '7 × 8' }, { problem: '9 + 4' }, { problem: '12 ÷ 3' }],
      remainingMs: 12_000,
    });

    assert.equal(banner.classList.contains('hidden'), false);
    assert.equal(keypadEl.classList.contains('hidden'), false);
    assert.equal(keypadEl.classList.contains('is-disabled'), false);

    // Problem 1: 56 via keypad taps + explicit Submit.
    keyBtn('5').dispatch('pointerdown', { button: 0 });
    keyBtn('6').dispatch('pointerdown', { button: 0 });
    assert.equal(inputEl.value, '56');
    assert.equal(client.sent.length, 0, 'no auto-submit in captcha');
    keyBtn('submit').dispatch('pointerdown', { button: 0 });
    assert.equal(inputEl.value, '');

    // Problem 2: typo 19 -> backspace -> 3 -> 13 -> Submit.
    keyBtn('1').dispatch('pointerdown', { button: 0 });
    keyBtn('9').dispatch('pointerdown', { button: 0 });
    keyBtn('backspace').dispatch('pointerdown', { button: 0 });
    keyBtn('3').dispatch('pointerdown', { button: 0 });
    keyBtn('submit').dispatch('pointerdown', { button: 0 });

    // Problem 3: 4 via hardware keyboard passthrough + Enter (iPad keyboard).
    inputEl.dispatch('keydown', { key: '4' });
    inputEl.dispatch('keydown', { key: 'Enter' });

    assert.deepEqual(client.sent, [
      { type: 'captcha-answer', value: '56' },
      { type: 'captcha-answer', value: '13' },
      { type: 'captcha-answer', value: '4' },
    ]);

    // After the 3rd answer, view enters "Checking…" and hides/disables keypad.
    assert.equal(inputEl.classList.contains('hidden'), true);
    assert.equal(keypadEl.classList.contains('hidden'), true);
    assert.equal(keypadEl.classList.contains('is-disabled'), true);

    // Settling verdict keeps keypad hidden until notice clears.
    client.receive({ type: 'captcha-result', verified: true });
    assert.equal(keypadEl.classList.contains('hidden'), true);

    cleanup();
    assert.equal(banner.removed, true);
  });

  test('keeps desktop Enter-key flow untouched when pointer is fine', () => {
    installEnv({ coarse: false });
    const client = makeClient();
    const cleanup = attachCaptchaUI({ client });

    const banner = body.children[0];
    const inputEl = banner.children.find((c) => c.className === 'captcha-input');
    assert.equal(inputEl.inputMode, 'numeric');
    assert.equal(inputEl.readOnly, false);

    client.receive({
      type: 'captcha',
      problems: [{ problem: '3 + 4' }],
      remainingMs: 12_000,
    });

    inputEl.value = '7';
    inputEl.dispatch('keydown', { key: 'Enter' });
    assert.deepEqual(client.sent, [{ type: 'captcha-answer', value: '7' }]);
    assert.equal(inputEl.value, '');
    cleanup();
  });
});
