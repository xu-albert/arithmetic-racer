// Protocol version mismatch handling over the real attachLobby + createRoomClient.
//
// When the server has deployed an incompatible protocol version (either via
// `PROTOCOL_MISMATCH` error on hello, or via a `state` snapshot announcing a
// higher `minProtocolVersion`), the lobby must:
//   - close the socket once (no reconnect spin-loop),
//   - fire `onProtocolMismatch` exactly once,
//   - skip race handoffs and avoid flashing a red error toast.

import { test, describe, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';

function fakeEl() {
  const classes = new Set();
  const el = {
    children: [],
    dataset: {},
    className: '',
    value: '',
    disabled: false,
    textContent: '',
    hidden: false,
    classList: {
      add: (...c) => c.forEach((x) => classes.add(x)),
      remove: (...c) => c.forEach((x) => classes.delete(x)),
      contains: (c) => classes.has(c),
      toggle: (c, on) => {
        const want = on === undefined ? !classes.has(c) : on;
        if (want) classes.add(c); else classes.delete(c);
        return want;
      },
    },
    append: (...k) => el.children.push(...k),
    addEventListener: () => {},
    removeEventListener: () => {},
    focus: () => {},
    select: () => {},
    remove: () => {},
    querySelector: () => null,
    querySelectorAll: () => [],
    nextSibling: null,
    set innerHTML(_) { el.children.length = 0; },
    get innerHTML() { return ''; },
  };
  el.parentNode = { insertBefore: (node) => el.children.push(node) };
  return el;
}

function installDom() {
  const els = new Map();
  globalThis.document = {
    getElementById: (id) => {
      if (!els.has(id)) els.set(id, fakeEl());
      return els.get(id);
    },
    querySelectorAll: () => [],
    querySelector: () => null,
    createElement: () => fakeEl(),
    body: fakeEl(),
    addEventListener: () => {},
  };
  globalThis.location = { host: 'localhost', origin: 'http://localhost', search: '', assign: () => {} };
  globalThis.history = { replaceState: () => {} };
  const store = new Map();
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  globalThis.crypto ??= { randomUUID: () => '11111111-2222-4333-8444-555555555555' };
  return els;
}

const sockets = [];
class FakePartySocket {
  constructor(opts) {
    this.opts = opts;
    this.readyState = 1;
    this.listeners = {};
    this.sent = [];
    this.closes = 0;
    this.reconnects = 0;
    sockets.push(this);
  }
  addEventListener(kind, fn) { (this.listeners[kind] ||= []).push(fn); }
  removeEventListener() {}
  send(raw) { this.sent.push(JSON.parse(raw)); }
  close() { this.closes++; }
  reconnect() { this.reconnects++; }
  opened() { for (const fn of this.listeners.open ?? []) fn(); }
  push(obj) { for (const fn of this.listeners.message ?? []) fn({ data: JSON.stringify(obj) }); }
}

mock.module('partysocket', { defaultExport: FakePartySocket });

const { attachLobby } = await import('./lobby.js');
const { PROTOCOL_VERSION, PROTOCOL_MISMATCH_CODE } = await import('./protocol.js');

describe('attachLobby protocol mismatch handling', () => {
  beforeEach(() => {
    sockets.length = 0;
  });

  test('PROTOCOL_MISMATCH error closes the socket once, calls onProtocolMismatch once, and shows no error toast', () => {
    const els = installDom();
    const mismatches = [];
    const handoffs = [];
    const lobby = attachLobby({
      roomId: 'a-b-c',
      screens: { 'lobby-room': fakeEl(), race: fakeEl(), results: fakeEl() },
      onRaceStart: (h) => handoffs.push(h),
      onProtocolMismatch: (info) => mismatches.push(info),
      deviceId: 'dev-1',
    });
    const ws = sockets.at(-1);

    ws.opened();
    assert.equal(ws.sent[0].protocolVersion, PROTOCOL_VERSION);

    ws.push({
      type: 'error',
      code: PROTOCOL_MISMATCH_CODE,
      message: 'Update available — please reload to continue.',
      protocolVersion: PROTOCOL_VERSION + 1,
      minProtocolVersion: PROTOCOL_VERSION + 1,
    });
    // Subsequent queued mismatch frame must not re-fire the prompt.
    ws.push({
      type: 'error',
      code: PROTOCOL_MISMATCH_CODE,
      message: 'Update available — please reload to continue.',
      protocolVersion: PROTOCOL_VERSION + 1,
      minProtocolVersion: PROTOCOL_VERSION + 1,
    });

    assert.equal(ws.closes, 1);
    assert.equal(mismatches.length, 1);
    assert.equal(mismatches[0].serverVersion, PROTOCOL_VERSION + 1);
    assert.equal(handoffs.length, 0);
    assert.equal(els.has('error-toast'), false, 'no competing red error toast');

    // Reconnect attempt (e.g. from auth-changed) is ignored after mismatch.
    lobby.client.reconnect();
    assert.equal(ws.reconnects, 0);
  });

  test('an incompatible state snapshot triggers onProtocolMismatch without opening the race screen', () => {
    installDom();
    const mismatches = [];
    const handoffs = [];
    attachLobby({
      roomId: 'a-b-c',
      mode: 'public',
      difficulty: 'medium',
      screens: { 'lobby-room': fakeEl(), race: fakeEl(), results: fakeEl() },
      onRaceStart: (h) => handoffs.push(h),
      onProtocolMismatch: (info) => mismatches.push(info),
      deviceId: 'dev-1',
    });
    const ws = sockets.at(-1);

    ws.push({
      type: 'state',
      protocolVersion: PROTOCOL_VERSION + 1,
      minProtocolVersion: PROTOCOL_VERSION + 1,
      youAre: 'p-1',
      state: {
        state: 'racing',
        raceLength: 10,
        difficulty: 'medium',
        problemSequence: [],
        players: [{ id: 'p-1', handle: 'Me', score: 0, finishMs: null }],
      },
    });

    assert.equal(ws.closes, 1);
    assert.equal(mismatches.length, 1);
    assert.equal(handoffs.length, 0, 'never hands off an incompatible racing snapshot');
  });
});
