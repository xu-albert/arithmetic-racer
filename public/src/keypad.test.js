import { test, describe, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import {
  KEYPAD_KEYS,
  DEFAULT_MAX_DIGITS,
  TOUCH_KEYPAD_MEDIA_QUERY,
  applyKeypadKey,
  attachKeypad,
} from './keypad.js';

function makeFakeEl(tag = 'div') {
  const classes = new Set();
  const attrs = new Map();
  const listeners = new Map();
  const el = {
    tag,
    children: [],
    dataset: {},
    className: '',
    value: '',
    type: undefined,
    inputMode: '',
    readOnly: false,
    disabled: false,
    textContent: '',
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
    remove() { el.removed = true; },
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
    listenerCount(type) {
      return listeners.get(type)?.size ?? 0;
    },
  };
  return el;
}

function makeFakeWindow({ coarse = false } = {}) {
  const changeListeners = new Set();
  const mql = {
    matches: coarse,
    media: TOUCH_KEYPAD_MEDIA_QUERY,
    addEventListener(type, fn) { if (type === 'change') changeListeners.add(fn); },
    removeEventListener(type, fn) { if (type === 'change') changeListeners.delete(fn); },
    setMatches(next) {
      mql.matches = next;
      for (const fn of [...changeListeners]) fn({ matches: next });
    },
    changeListenerCount() { return changeListeners.size; },
  };
  return {
    mql,
    win: {
      matchMedia(query) {
        assert.equal(query, TOUCH_KEYPAD_MEDIA_QUERY);
        return mql;
      },
    },
  };
}

describe('applyKeypadKey', () => {
  test('appends digits 0-9 without ever auto-submitting', () => {
    let state = { value: '', submit: false };
    for (const d of ['1', '0', '8']) {
      state = applyKeypadKey(state.value, d);
      assert.equal(state.submit, false, 'digit entry must never auto-submit');
    }
    assert.equal(state.value, '108');
  });

  test('allows single digit zero for answers equal to 0', () => {
    const afterZero = applyKeypadKey('', '0');
    assert.deepEqual(afterZero, { value: '0', submit: false });
    const afterSubmit = applyKeypadKey(afterZero.value, 'submit');
    assert.deepEqual(afterSubmit, { value: '0', submit: true });
  });

  test('backspace deletes the last character and is a no-op on empty string', () => {
    assert.deepEqual(applyKeypadKey('42', 'backspace'), { value: '4', submit: false });
    assert.deepEqual(applyKeypadKey('4', 'backspace'), { value: '', submit: false });
    assert.deepEqual(applyKeypadKey('', 'backspace'), { value: '', submit: false });
  });

  test('submit requires non-empty input', () => {
    assert.deepEqual(applyKeypadKey('', 'submit'), { value: '', submit: false });
    assert.deepEqual(applyKeypadKey('   ', 'submit'), { value: '   ', submit: false });
    assert.deepEqual(applyKeypadKey('17', 'submit'), { value: '17', submit: true });
  });

  test('enforces maxDigits cap and ignores unknown keys', () => {
    const maxed = '1'.repeat(DEFAULT_MAX_DIGITS);
    assert.deepEqual(applyKeypadKey(maxed, '9'), { value: maxed, submit: false });
    assert.deepEqual(applyKeypadKey('12', '3', { maxDigits: 2 }), { value: '12', submit: false });
    assert.deepEqual(applyKeypadKey('12', '-'), { value: '12', submit: false });
    assert.deepEqual(applyKeypadKey('12', '.'), { value: '12', submit: false });
  });
});

describe('attachKeypad', () => {
  beforeEach(() => {
    globalThis.document = {
      createElement: (tag) => makeFakeEl(tag),
    };
  });

  afterEach(() => {
    mock.timers.reset();
    delete globalThis.document;
  });

  function setup({ coarse = true, inputType = 'number', inputMode = 'numeric', disabled = false } = {}) {
    const { win, mql } = makeFakeWindow({ coarse });
    const container = makeFakeEl('section');
    const input = makeFakeEl('input');
    input.type = inputType;
    input.inputMode = inputMode;
    input.setAttribute('inputmode', inputMode);
    input.disabled = disabled;

    const submitted = [];
    const keypad = attachKeypad({
      input,
      container,
      win,
      id: 'test-keypad',
      onSubmit: () => {
        submitted.push(input.value);
        input.value = '';
      },
    });

    const keyBtn = (k) => keypad.element.children.find((b) => b.dataset.key === k);
    return { keypad, input, container, submitted, keyBtn, mql };
  }

  test('renders a 4x3 non-negative integer grid with right-thumb Submit key', () => {
    const { keypad } = setup({ coarse: true });
    assert.equal(keypad.element.children.length, 12);
    assert.deepEqual(
      keypad.element.children.map((b) => b.dataset.key),
      ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'backspace', '0', 'submit'],
    );
    assert.deepEqual(
      KEYPAD_KEYS.map((k) => k.label),
      ['1', '2', '3', '4', '5', '6', '7', '8', '9', '⌫', '0', '⏎'],
    );
    for (const btn of keypad.element.children) {
      assert.equal(btn.type, 'button');
      assert.ok(btn.getAttribute('aria-label'));
    }
    assert.equal(keypad.element.children[11].dataset.key, 'submit');
    assert.equal(keypad.element.children[11].getAttribute('aria-label'), 'Submit');
    keypad.destroy();
  });

  test('enters digits, backspaces, and submits on pointerdown with zero lag', () => {
    const { keypad, input, submitted, keyBtn } = setup({ coarse: true });

    const ev1 = keyBtn('4').dispatch('pointerdown', { button: 0 });
    assert.equal(ev1.defaultPrevented, true, 'pointerdown prevents focus steal / soft keyboard');
    assert.equal(keyBtn('4').classList.contains('is-pressed'), true);
    keyBtn('4').dispatch('pointerup');
    assert.equal(keyBtn('4').classList.contains('is-pressed'), false);

    keyBtn('9').dispatch('pointerdown', { button: 0 });
    assert.equal(input.value, '49');
    assert.deepEqual(submitted, [], 'must not auto-submit on digit entry');

    keyBtn('backspace').dispatch('pointerdown', { button: 0 });
    assert.equal(input.value, '4');

    keyBtn('2').dispatch('pointerdown', { button: 0 });
    assert.equal(input.value, '42');

    keyBtn('submit').dispatch('pointerdown', { button: 0 });
    assert.deepEqual(submitted, ['42']);
    assert.equal(input.value, '');

    // Pressing submit on an empty box does nothing.
    keyBtn('submit').dispatch('pointerdown', { button: 0 });
    assert.deepEqual(submitted, ['42']);
    keypad.destroy();
  });

  test('suppresses synthetic click after pointerdown, allows rapid double-taps, and still supports keyboard click', () => {
    mock.timers.enable({ apis: ['Date'], now: 1000 });
    const { keypad, input, submitted, keyBtn } = setup({ coarse: true });

    // Single tap: pointerdown followed shortly by synthetic click -> enters '1' only once.
    keyBtn('1').dispatch('pointerdown', { button: 0 });
    mock.timers.setTime(1040);
    keyBtn('1').dispatch('click');
    assert.equal(input.value, '1');

    // Rapid second tap of the same digit (e.g. answering '11') -> enters second '1'.
    mock.timers.setTime(1120);
    keyBtn('1').dispatch('pointerdown', { button: 0 });
    mock.timers.setTime(1150);
    keyBtn('1').dispatch('click');
    assert.equal(input.value, '11');

    // Keyboard / VoiceOver click with no preceding pointerdown -> enters '5'.
    keyBtn('5').dispatch('click');
    assert.equal(input.value, '115');

    // Secondary mouse button on pointerdown is ignored.
    keyBtn('9').dispatch('pointerdown', { button: 2 });
    assert.equal(input.value, '115');

    // Submit via pointerdown + synthetic click submits only once.
    keyBtn('submit').dispatch('pointerdown', { button: 0 });
    mock.timers.setTime(1180);
    keyBtn('submit').dispatch('click');
    assert.deepEqual(submitted, ['115']);
    keypad.destroy();
  });

  test('suppresses trailing synthetic click after a long press (>= 400ms) on digit, backspace, and submit keys', () => {
    mock.timers.enable({ apis: ['Date'], now: 1000 });
    const { keypad, input, submitted, keyBtn } = setup({ coarse: true });

    // Hold '5' for 600ms, release, then receive trailing synthetic click.
    keyBtn('5').dispatch('pointerdown', { button: 0 });
    mock.timers.setTime(1600);
    keyBtn('5').dispatch('pointerup');
    mock.timers.setTime(1610);
    keyBtn('5').dispatch('click');
    assert.equal(input.value, '5');

    // Add '2', then hold 'backspace' for 750ms and release -> deletes only '2'.
    mock.timers.setTime(1700);
    keyBtn('2').dispatch('pointerdown', { button: 0 });
    keyBtn('2').dispatch('pointerup');
    assert.equal(input.value, '52');

    mock.timers.setTime(1800);
    keyBtn('backspace').dispatch('pointerdown', { button: 0 });
    mock.timers.setTime(2550);
    keyBtn('backspace').dispatch('pointerup');
    mock.timers.setTime(2560);
    keyBtn('backspace').dispatch('click');
    assert.equal(input.value, '5');

    // Hold 'submit' for 650ms and release -> submits once even if input is refilled before synthetic click.
    mock.timers.setTime(2700);
    keyBtn('submit').dispatch('pointerdown', { button: 0 });
    input.value = '9';
    mock.timers.setTime(3350);
    keyBtn('submit').dispatch('pointerup');
    mock.timers.setTime(3360);
    keyBtn('submit').dispatch('click');
    assert.deepEqual(submitted, ['5']);
    assert.equal(input.value, '9');

    // After the suppression window, a keyboard/assistive-tech click without pointerdown still works.
    mock.timers.setTime(4000);
    keyBtn('5').dispatch('click');
    assert.equal(input.value, '95');

    // A stray pointerup without a preceding pointerdown does not suppress a keyboard click.
    keyBtn('3').dispatch('pointerup');
    keyBtn('3').dispatch('click');
    assert.equal(input.value, '953');

    // pointercancel clears pressed state so a later stray pointerup does not suppress a keyboard click.
    keyBtn('4').dispatch('pointerdown', { button: 0 });
    keyBtn('4').dispatch('pointercancel');
    mock.timers.setTime(4600);
    keyBtn('4').dispatch('pointerup');
    keyBtn('4').dispatch('click');
    assert.equal(input.value, '95344');

    keypad.destroy();
  });

  test('suppresses OS soft keyboard on coarse-pointer devices and restores attributes on destroy or pointer change', () => {
    const { keypad, input, mql } = setup({ coarse: true, inputType: 'number', inputMode: 'numeric' });

    assert.equal(keypad.isTouchActive(), true);
    assert.equal(input.type, 'text', 'switches number -> text for reliable WebKit inputmode=none');
    assert.equal(input.inputMode, 'none');
    assert.equal(input.getAttribute('inputmode'), 'none');
    assert.equal(input.readOnly, true);
    assert.equal(input.hasAttribute('readonly'), true);
    assert.equal(input.classList.contains('keypad-bound'), true);

    // Switching to fine pointer (e.g. attaching iPad trackpad) restores native input.
    mql.setMatches(false);
    assert.equal(keypad.isTouchActive(), false);
    assert.equal(input.type, 'number');
    assert.equal(input.inputMode, 'numeric');
    assert.equal(input.getAttribute('inputmode'), 'numeric');
    assert.equal(input.readOnly, false);
    assert.equal(input.hasAttribute('readonly'), false);
    assert.equal(input.classList.contains('keypad-bound'), false);

    // Switching back to coarse re-applies, and destroy restores again.
    mql.setMatches(true);
    assert.equal(input.readOnly, true);
    keypad.destroy();
    assert.equal(input.type, 'number');
    assert.equal(input.inputMode, 'numeric');
    assert.equal(input.readOnly, false);
    assert.equal(keypad.element.removed, true);
    assert.equal(mql.changeListenerCount(), 0);
    assert.equal(input.listenerCount('keydown'), 0);
  });

  test('leaves desktop (pointer: fine) input attributes completely untouched', () => {
    const { keypad, input } = setup({ coarse: false, inputType: 'number', inputMode: 'numeric' });

    assert.equal(keypad.isTouchActive(), false);
    assert.equal(input.type, 'number');
    assert.equal(input.inputMode, 'numeric');
    assert.equal(input.getAttribute('inputmode'), 'numeric');
    assert.equal(input.readOnly, false);
    assert.equal(input.classList.contains('keypad-bound'), false);

    // Desktop keydown is not intercepted by keypad.
    const ev = input.dispatch('keydown', { key: '5' });
    assert.equal(ev.defaultPrevented, false);
    assert.equal(input.value, '');
    keypad.destroy();
  });

  test('forwards hardware-keyboard digits and Backspace while readOnly is active in touch mode', () => {
    const { keypad, input, submitted } = setup({ coarse: true });

    const ev5 = input.dispatch('keydown', { key: '5' });
    assert.equal(ev5.defaultPrevented, true);
    input.dispatch('keydown', { key: '6' });
    assert.equal(input.value, '56');

    const evBs = input.dispatch('keydown', { key: 'Backspace' });
    assert.equal(evBs.defaultPrevented, true);
    assert.equal(input.value, '5');

    // Browser shortcuts with modifiers are left alone.
    const evShortcut = input.dispatch('keydown', { key: '5', metaKey: true });
    assert.equal(evShortcut.defaultPrevented, false);
    assert.equal(input.value, '5');

    // Enter is left for the caller's own keydown listener (no double-submit).
    const evEnter = input.dispatch('keydown', { key: 'Enter' });
    assert.equal(evEnter.defaultPrevented, false);
    assert.deepEqual(submitted, []);
    keypad.destroy();
  });

  test('blocks taps and hardware keyboard passthrough while disabled', () => {
    const { keypad, input, submitted, keyBtn } = setup({ coarse: true, disabled: true });

    assert.equal(keypad.element.classList.contains('is-disabled'), true);
    assert.equal(keyBtn('7').disabled, true);

    keyBtn('7').dispatch('pointerdown', { button: 0 });
    keyBtn('submit').dispatch('pointerdown', { button: 0 });
    input.dispatch('keydown', { key: '7' });
    assert.equal(input.value, '');
    assert.deepEqual(submitted, []);

    input.disabled = false;
    keypad.setDisabled(false);
    assert.equal(keyBtn('7').disabled, false);

    keyBtn('7').dispatch('pointerdown', { button: 0 });
    keyBtn('submit').dispatch('pointerdown', { button: 0 });
    assert.deepEqual(submitted, ['7']);
    keypad.destroy();
  });
});
