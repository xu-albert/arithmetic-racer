// Touch-friendly 4x3 numeric keypad for coarse-pointer devices.
//
// Desktop (pointer: fine) keeps its native physical keyboard + Enter flow
// completely untouched. On coarse-pointer devices (iOS Safari, Android
// browsers, tablets), this module:
//   - renders a 4x3 non-negative integer grid (1-9, Backspace, 0, Submit)
//     triggered on pointerdown for zero-lag entry
//   - suppresses the OS soft keyboard (inputmode="none" + readOnly) so iOS's
//     Return-less number pad never pops up or obscures the custom keypad
//   - forwards physical-keyboard digits and Backspace while readOnly is active
//     so iPad / Bluetooth keyboard users still type seamlessly
//   - always requires explicit Submit (never auto-submits) to preserve parity
//     with desktop Enter-key calibration in worker/plausibility.js

export const TOUCH_KEYPAD_MEDIA_QUERY = '(pointer: coarse)';
export const DEFAULT_MAX_DIGITS = 8;

// Suppress synthetic clicks fired immediately after pointerdown so a single
// tap never enters a digit or submits twice, while still allowing keyboard
// (Tab + Space/Enter) and assistive-tech (VoiceOver) click activation.
const CLICK_SUPPRESS_MS = 400;

export const KEYPAD_KEYS = Object.freeze([
  Object.freeze({ key: '1', label: '1', ariaLabel: '1', kind: 'digit' }),
  Object.freeze({ key: '2', label: '2', ariaLabel: '2', kind: 'digit' }),
  Object.freeze({ key: '3', label: '3', ariaLabel: '3', kind: 'digit' }),
  Object.freeze({ key: '4', label: '4', ariaLabel: '4', kind: 'digit' }),
  Object.freeze({ key: '5', label: '5', ariaLabel: '5', kind: 'digit' }),
  Object.freeze({ key: '6', label: '6', ariaLabel: '6', kind: 'digit' }),
  Object.freeze({ key: '7', label: '7', ariaLabel: '7', kind: 'digit' }),
  Object.freeze({ key: '8', label: '8', ariaLabel: '8', kind: 'digit' }),
  Object.freeze({ key: '9', label: '9', ariaLabel: '9', kind: 'digit' }),
  Object.freeze({ key: 'backspace', label: '⌫', ariaLabel: 'Backspace', kind: 'backspace' }),
  Object.freeze({ key: '0', label: '0', ariaLabel: '0', kind: 'digit' }),
  Object.freeze({ key: 'submit', label: '⏎', ariaLabel: 'Submit', kind: 'submit' }),
]);

/**
 * Pure state transition for a single keypad key press.
 * Never auto-submits: `submit` is true only on an explicit 'submit' key press
 * with a non-empty value.
 */
export function applyKeypadKey(currentValue, key, { maxDigits = DEFAULT_MAX_DIGITS } = {}) {
  const value = String(currentValue ?? '');
  if (key === 'backspace') {
    return { value: value.slice(0, -1), submit: false };
  }
  if (key === 'submit') {
    return { value, submit: value.trim().length > 0 };
  }
  if (/^[0-9]$/.test(key)) {
    if (value.length >= maxDigits) return { value, submit: false };
    return { value: value + key, submit: false };
  }
  return { value, submit: false };
}

/** True when the primary pointer is coarse (touch mobile / tablet). */
export function isTouchKeypadDevice(win = globalThis.window) {
  if (!win || typeof win.matchMedia !== 'function') return false;
  return Boolean(win.matchMedia(TOUCH_KEYPAD_MEDIA_QUERY)?.matches);
}

/**
 * Mount a 4x3 numeric keypad bound to `input` inside `container`.
 *
 * @param {object} opts
 * @param {HTMLInputElement} opts.input
 * @param {HTMLElement} opts.container
 * @param {() => void} opts.onSubmit
 * @param {string} [opts.id]
 * @param {string} [opts.className]
 * @param {number} [opts.maxDigits]
 * @param {Window} [opts.win]
 */
export function attachKeypad({
  input,
  container,
  onSubmit,
  id,
  className,
  maxDigits = DEFAULT_MAX_DIGITS,
  win = globalThis.window,
}) {
  const root = document.createElement('div');
  if (id) root.id = id;
  root.className = ['num-keypad', className].filter(Boolean).join(' ');
  root.setAttribute('role', 'group');
  root.setAttribute('aria-label', 'Numeric keypad');

  let disabled = Boolean(input.disabled);
  let touchActive = false;
  let appliedTouchAttrs = false;
  let origType;
  let origInputMode;
  let hadInputModeAttr = false;
  let origReadOnly = false;
  let hadReadOnlyAttr = false;

  const buttons = [];
  const cleanups = [];

  function triggerKey(key) {
    if (disabled || input.disabled) return;
    const next = applyKeypadKey(input.value, key, { maxDigits });
    if (next.value !== String(input.value ?? '')) {
      input.value = next.value;
    }
    if (next.submit) {
      onSubmit();
    }
  }

  for (const spec of KEYPAD_KEYS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `num-keypad__key num-keypad__key--${spec.kind}`;
    btn.dataset.key = spec.key;
    btn.textContent = spec.label;
    btn.setAttribute('aria-label', spec.ariaLabel);
    btn.disabled = disabled;

    let lastPointerDownAt = -Infinity;

    function onPointerDown(e) {
      if (typeof e.button === 'number' && e.button !== 0) return;
      e.preventDefault?.();
      if (disabled || input.disabled) return;
      lastPointerDownAt = Date.now();
      btn.classList.add('is-pressed');
      triggerKey(spec.key);
    }

    function clearPressed() {
      btn.classList.remove('is-pressed');
    }

    function onClick(e) {
      if (Date.now() - lastPointerDownAt < CLICK_SUPPRESS_MS) return;
      e.preventDefault?.();
      triggerKey(spec.key);
    }

    btn.addEventListener('pointerdown', onPointerDown);
    btn.addEventListener('pointerup', clearPressed);
    btn.addEventListener('pointercancel', clearPressed);
    btn.addEventListener('pointerleave', clearPressed);
    btn.addEventListener('click', onClick);

    cleanups.push(() => {
      btn.removeEventListener('pointerdown', onPointerDown);
      btn.removeEventListener('pointerup', clearPressed);
      btn.removeEventListener('pointercancel', clearPressed);
      btn.removeEventListener('pointerleave', clearPressed);
      btn.removeEventListener('click', onClick);
    });

    buttons.push(btn);
    root.append(btn);
  }

  function applyTouchMode(active) {
    touchActive = Boolean(active);
    root.classList.toggle('num-keypad--active', touchActive);

    if (touchActive && !appliedTouchAttrs) {
      origType = input.type;
      const attrInputMode = typeof input.getAttribute === 'function' ? input.getAttribute('inputmode') : null;
      origInputMode = input.inputMode || attrInputMode || '';
      hadInputModeAttr = typeof input.hasAttribute === 'function'
        ? input.hasAttribute('inputmode')
        : Boolean(origInputMode);
      origReadOnly = Boolean(input.readOnly);
      hadReadOnlyAttr = typeof input.hasAttribute === 'function'
        ? input.hasAttribute('readonly')
        : origReadOnly;

      // Switch number -> text so iOS WebKit reliably honours inputmode="none"
      // and avoids number-input value restrictions during keypad editing.
      if (input.type === 'number') input.type = 'text';
      input.inputMode = 'none';
      input.setAttribute?.('inputmode', 'none');
      input.readOnly = true;
      input.setAttribute?.('readonly', '');
      input.classList?.add('keypad-bound');
      appliedTouchAttrs = true;
    } else if (!touchActive && appliedTouchAttrs) {
      if (origType !== undefined && input.type !== origType) input.type = origType;
      if (origInputMode !== undefined) input.inputMode = origInputMode;
      if (hadInputModeAttr && origInputMode) {
        input.setAttribute?.('inputmode', origInputMode);
      } else {
        input.removeAttribute?.('inputmode');
      }
      input.readOnly = origReadOnly;
      if (hadReadOnlyAttr) input.setAttribute?.('readonly', '');
      else input.removeAttribute?.('readonly');
      input.classList?.remove('keypad-bound');
      appliedTouchAttrs = false;
    }
  }

  // Hardware keyboard passthrough: when touch mode marks the input readOnly
  // to suppress the OS soft keyboard, an attached Bluetooth / iPad keyboard
  // still fires keydown on the focused input. Enter stays owned by the
  // caller's own keydown listener so it never double-submits.
  function onInputKeyDown(e) {
    if (!touchActive || disabled || input.disabled) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (/^[0-9]$/.test(e.key)) {
      e.preventDefault?.();
      triggerKey(e.key);
    } else if (e.key === 'Backspace') {
      e.preventDefault?.();
      triggerKey('backspace');
    }
  }

  input.addEventListener('keydown', onInputKeyDown);

  const mql = win && typeof win.matchMedia === 'function'
    ? win.matchMedia(TOUCH_KEYPAD_MEDIA_QUERY)
    : null;

  function onMediaChange(e) {
    applyTouchMode(Boolean(e?.matches ?? mql?.matches));
  }

  applyTouchMode(Boolean(mql?.matches));
  mql?.addEventListener?.('change', onMediaChange);

  function setDisabled(flag) {
    disabled = Boolean(flag);
    root.classList.toggle('is-disabled', disabled);
    root.setAttribute('aria-disabled', disabled ? 'true' : 'false');
    for (const btn of buttons) {
      btn.disabled = disabled;
      if (disabled) btn.classList.remove('is-pressed');
    }
  }

  setDisabled(disabled);
  container.append(root);

  function destroy() {
    mql?.removeEventListener?.('change', onMediaChange);
    input.removeEventListener('keydown', onInputKeyDown);
    for (const fn of cleanups) fn();
    cleanups.length = 0;
    applyTouchMode(false);
    root.remove();
  }

  return {
    element: root,
    setDisabled,
    isTouchActive: () => touchActive,
    destroy,
  };
}
