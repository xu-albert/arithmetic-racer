// The real room client over stubbed browser parts: PartySocket, location,
// localStorage and the page the pagehide/pageshow events fire on.
//
// Back/forward cache: following a link mid-race froze the page with its socket
// open, so the room never got a close: the seat stayed connected, its
// reconnect grace never started, and a racer who had left was never dropped.
//
// Names: the hello offers the one guest name solo also uses, and a username
// the room seats a signed-in player under is never kept as that guest name.

import { test, describe, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';

const sockets = [];
class FakePartySocket {
  constructor(opts) {
    this.opts = opts;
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
  closed() { for (const fn of this.listeners.close ?? []) fn(); }
  push(obj) { for (const fn of this.listeners.message ?? []) fn({ data: JSON.stringify(obj) }); }
}

mock.module('partysocket', { defaultExport: FakePartySocket });

const { createRoomClient } = await import('./room-client.js');

function installBrowser() {
  globalThis.location = { host: 'localhost' };
  const store = new Map();
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  globalThis.crypto ??= { randomUUID: () => '11111111-2222-4333-8444-555555555555' };
}

function openClient() {
  const page = new EventTarget();
  const client = createRoomClient({ roomId: 'a-b-c', page });
  const fire = (type, persisted) => {
    const e = new Event(type);
    e.persisted = persisted;
    page.dispatchEvent(e);
  };
  return { client, ws: sockets[sockets.length - 1], fire };
}

describe('the room socket and the back/forward cache', () => {
  beforeEach(() => {
    sockets.length = 0;
    installBrowser();
  });

  test('entering the cache closes the socket, so the room starts the seat\'s grace', () => {
    const { ws, fire } = openClient();
    fire('pagehide', true);
    assert.equal(ws.closes, 1);
  });

  test('coming back out reconnects, which reclaims the seat through hello', () => {
    const { ws, fire } = openClient();
    fire('pagehide', true);
    fire('pageshow', true);
    assert.equal(ws.reconnects, 1);
  });

  test('a page that is really unloading, or an ordinary first show, is left to the browser', () => {
    const { ws, fire } = openClient();
    fire('pageshow', false);
    fire('pagehide', false);
    fire('pageshow', true);
    assert.equal(ws.closes, 0);
    assert.equal(ws.reconnects, 0);
  });

  test('a room this page closed on purpose stays closed after a trip through the cache', () => {
    // Refusal, expiry and Leave all close the client; restoring the page must
    // not reopen a room the lobby already walked away from.
    const { client, ws, fire } = openClient();
    client.close();
    fire('pagehide', true);
    fire('pageshow', true);
    assert.equal(ws.closes, 1);
    assert.equal(ws.reconnects, 0);
  });
});

describe('unexpected socket close notifications', () => {
  beforeEach(() => {
    sockets.length = 0;
    installBrowser();
  });

  test('onClose fires on unexpected socket drop and stops firing after unsubscribe', () => {
    const { client, ws } = openClient();
    let drops = 0;
    const off = client.onClose(() => { drops++; });

    ws.closed();
    assert.equal(drops, 1);

    off();
    ws.closed();
    assert.equal(drops, 1);
  });

  test('onClose stays silent for deliberate close, bfcache pagehide, and protocol mismatch', async () => {
    const { PROTOCOL_VERSION, PROTOCOL_MISMATCH_CODE } = await import('./protocol.js');
    let drops = 0;

    const a = openClient();
    a.client.onClose(() => { drops++; });
    a.client.close();
    a.ws.closed();

    const b = openClient();
    b.client.onClose(() => { drops++; });
    b.fire('pagehide', true);
    b.ws.closed();

    const c = openClient();
    c.client.onClose(() => { drops++; });
    c.ws.push({
      type: 'error',
      code: PROTOCOL_MISMATCH_CODE,
      protocolVersion: PROTOCOL_VERSION + 1,
      minProtocolVersion: PROTOCOL_VERSION + 1,
    });
    c.ws.closed();

    assert.equal(drops, 0);
  });
});

describe('the name the room client offers and keeps', () => {
  beforeEach(() => {
    sockets.length = 0;
    installBrowser();
  });

  test('a guest who raced solo first is offered to the room under that same name', () => {
    localStorage.setItem('anonHandle', 'ZestyHare');
    const { ws } = openClient();
    ws.opened();
    assert.equal(ws.sent[0].type, 'hello');
    assert.equal(ws.sent[0].handle, 'ZestyHare');
  });

  test('a room-issued guest handle is kept, and is what solo races under next', async () => {
    const { getGuestHandle } = await import('./identity.js');
    const { ws } = openClient();
    ws.opened();
    ws.push({ type: 'hello-ack', playerId: 'p-1', handle: 'JollyHeron', handleFromAccount: false });
    assert.equal(localStorage.getItem('racerHandle'), 'JollyHeron');
    assert.equal(getGuestHandle(), 'JollyHeron');
  });

  test('a username the room seated this player under is not kept as the guest name', () => {
    localStorage.setItem('racerHandle', 'JollyHeron');
    const { ws } = openClient();
    ws.opened();
    ws.push({ type: 'hello-ack', playerId: 'p-1', handle: 'RealRacer', handleFromAccount: true });
    assert.equal(localStorage.getItem('racerHandle'), 'JollyHeron');
  });
});

describe('protocol version handshake and mismatch stop-reconnect', () => {
  beforeEach(() => {
    sockets.length = 0;
    installBrowser();
  });

  test('hello announces the shared PROTOCOL_VERSION integer', async () => {
    const { PROTOCOL_VERSION } = await import('./protocol.js');
    const { ws } = openClient();
    ws.opened();
    assert.equal(ws.sent[0].type, 'hello');
    assert.equal(ws.sent[0].protocolVersion, PROTOCOL_VERSION);
  });

  test('PROTOCOL_MISMATCH error closes the socket once and blocks reconnects and bfcache reopen', async () => {
    const { PROTOCOL_VERSION, PROTOCOL_MISMATCH_CODE } = await import('./protocol.js');
    const { client, ws, fire } = openClient();
    const seen = [];
    client.on((m) => seen.push(m));

    ws.push({
      type: 'error',
      code: PROTOCOL_MISMATCH_CODE,
      message: 'Update available — please reload to continue.',
      protocolVersion: PROTOCOL_VERSION + 1,
      minProtocolVersion: PROTOCOL_VERSION + 1,
    });
    // Follow-up frame after mismatch is dropped.
    ws.push({ type: 'state', state: {} });

    assert.equal(ws.closes, 1);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].code, PROTOCOL_MISMATCH_CODE);

    client.reconnect();
    fire('pagehide', true);
    fire('pageshow', true);
    assert.equal(ws.reconnects, 0, 'never reconnect-loops after a protocol mismatch');
  });

  test('state frame advertising a higher minProtocolVersion closes the socket immediately', async () => {
    const { PROTOCOL_VERSION } = await import('./protocol.js');
    const { client, ws } = openClient();
    const seen = [];
    client.on((m) => seen.push(m));

    ws.push({
      type: 'state',
      protocolVersion: PROTOCOL_VERSION + 1,
      minProtocolVersion: PROTOCOL_VERSION + 1,
      state: { state: 'lobby', players: [] },
      youAre: null,
    });
    ws.opened();

    assert.equal(ws.closes, 1);
    assert.equal(seen.length, 1);
    assert.equal(ws.sent.length, 0, 'does not send hello on a mismatched socket');
    client.reconnect();
    assert.equal(ws.reconnects, 0);
  });
});

describe('unexpected socket close notifications', () => {
  beforeEach(() => {
    sockets.length = 0;
    installBrowser();
  });

  test('onClose fires on unexpected socket drop and stops firing after unsubscribe', () => {
    const { client, ws } = openClient();
    let drops = 0;
    const off = client.onClose(() => { drops++; });

    ws.closed();
    assert.equal(drops, 1);

    off();
    ws.closed();
    assert.equal(drops, 1);
  });

  test('onClose stays silent for deliberate close, bfcache pagehide, and protocol mismatch', async () => {
    const { PROTOCOL_VERSION, PROTOCOL_MISMATCH_CODE } = await import('./protocol.js');
    let drops = 0;

    const a = openClient();
    a.client.onClose(() => { drops++; });
    a.client.close();
    a.ws.closed();

    const b = openClient();
    b.client.onClose(() => { drops++; });
    b.fire('pagehide', true);
    b.ws.closed();

    const c = openClient();
    c.client.onClose(() => { drops++; });
    c.ws.push({
      type: 'error',
      code: PROTOCOL_MISMATCH_CODE,
      protocolVersion: PROTOCOL_VERSION + 1,
      minProtocolVersion: PROTOCOL_VERSION + 1,
    });
    c.ws.closed();

    assert.equal(drops, 0);
  });
});
