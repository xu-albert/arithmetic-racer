import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { showStaleClientBanner, DEFAULT_STALE_CLIENT_MESSAGE } from './stale-client-banner.js';

function fakeEl(tag = 'div') {
  const classes = new Set();
  const attrs = {};
  const listeners = {};
  const el = {
    tagName: tag.toUpperCase(),
    id: '',
    type: '',
    className: '',
    textContent: '',
    children: [],
    focused: 0,
    classList: {
      add: (...c) => c.forEach((x) => classes.add(x)),
      remove: (...c) => c.forEach((x) => classes.delete(x)),
      contains: (c) => classes.has(c),
    },
    setAttribute: (k, v) => { attrs[k] = v; },
    getAttribute: (k) => attrs[k],
    append: (...nodes) => { el.children.push(...nodes); },
    appendChild: (node) => { el.children.push(node); return node; },
    addEventListener: (ev, fn) => { (listeners[ev] ||= []).push(fn); },
    dispatch: (ev) => { for (const fn of listeners[ev] ?? []) fn(); },
    focus: () => { el.focused++; },
  };
  return el;
}

function fakeDoc({ preExisting = false } = {}) {
  const byId = new Map();
  const body = fakeEl('body');
  if (preExisting) {
    const banner = fakeEl('div');
    banner.id = 'update-banner';
    banner.classList.add('hidden');
    const msg = fakeEl('span');
    msg.id = 'update-banner-message';
    const btn = fakeEl('button');
    btn.id = 'update-banner-reload';
    banner.append(msg, btn);
    byId.set('update-banner', banner);
    byId.set('update-banner-message', msg);
    byId.set('update-banner-reload', btn);
  }
  return {
    body,
    getElementById: (id) => byId.get(id) ?? null,
    createElement: (tag) => {
      const el = fakeEl(tag);
      return new Proxy(el, {
        set(target, prop, value) {
          target[prop] = value;
          if (prop === 'id' && value) byId.set(value, target);
          return true;
        },
      });
    },
  };
}

describe('showStaleClientBanner', () => {
  test('reveals pre-existing #update-banner, sets default message, and reloads on button click', () => {
    const doc = fakeDoc({ preExisting: true });
    let reloads = 0;
    const banner = showStaleClientBanner({ doc, reload: () => reloads++ });

    assert.equal(banner.classList.contains('hidden'), false);
    assert.equal(doc.getElementById('update-banner-message').textContent, DEFAULT_STALE_CLIENT_MESSAGE);
    const btn = doc.getElementById('update-banner-reload');
    assert.equal(btn.focused, 1);

    btn.dispatch('click');
    assert.equal(reloads, 1);
  });

  test('mounts #update-banner on document.body when absent and honors a custom server message', () => {
    const doc = fakeDoc({ preExisting: false });
    let reloads = 0;
    const banner = showStaleClientBanner({
      doc,
      message: 'New version deployed — please reload.',
      reload: () => reloads++,
    });

    assert.equal(doc.body.children.length, 1);
    assert.equal(banner.getAttribute('role'), 'alert');
    assert.equal(banner.getAttribute('aria-live'), 'assertive');
    assert.equal(doc.getElementById('update-banner-message').textContent, 'New version deployed — please reload.');

    doc.getElementById('update-banner-reload').dispatch('click');
    assert.equal(reloads, 1);
  });

  test('repeated calls are idempotent and never stack duplicate reload listeners', () => {
    const doc = fakeDoc({ preExisting: false });
    let reloads = 0;
    showStaleClientBanner({ doc, reload: () => reloads++ });
    showStaleClientBanner({ doc, reload: () => reloads++ });

    assert.equal(doc.body.children.length, 1);
    doc.getElementById('update-banner-reload').dispatch('click');
    assert.equal(reloads, 1);
  });
});
