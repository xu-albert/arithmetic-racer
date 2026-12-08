import PartySocket from 'partysocket';
import { getOrCreateRacerId, getGuestHandle, setStoredHandle, getOrCreateDeviceId } from './identity.js';
import { PROTOCOL_VERSION, checkServerProtocolMessage } from './protocol.js';

/**
 * @param {object} opts
 * @param {string} opts.roomId
 * @param {string} [opts.mode]        - 'public' routes to public-race-room party
 * @param {string} [opts.difficulty]  - included in hello for public mode
 * @param {string} [opts.deviceId]    - included in hello for public mode
 * @param {string} [opts.admissionPass] - short-lived server-issued room pass
 * @param {EventTarget} [opts.page] - where pagehide/pageshow fire; the window
 */
export function createRoomClient({
  roomId,
  mode,
  difficulty,
  deviceId,
  admissionPass,
  page = globalThis,
} = {}) {
  const party = mode === 'public' ? 'public-race-room' : 'race-room';

  // Checked by the Worker on every connection, a reconnect included.
  const ws = new PartySocket({
    host: location.host,
    party,
    room: roomId,
    query: { admission: admissionPass },
  });
  const listeners = new Set();
  // Fired on every (re)open, after hello has been sent. The catch-up batch a
  // reconnecting runner holds (remote-runner.js) rides on this: hello-first is
  // what lets the room resolve the seat before the batch arrives.
  const openListeners = new Set();
  // Fired on unexpected socket drops (not deliberate closes, protocol
  // mismatches, or bfcache pagehide) so the lobby can mark itself reconnecting
  // instead of leaving stale controls active.
  const closeListeners = new Set();
  // The server's ephemeral, per-room id for this player, learned from
  // hello-ack. Every `playerId` the server puts on the wire is one of these —
  // the racerId we send in `hello` is a secret and never comes back out.
  let myPlayerId = null;

  // `closedByCaller` keeps a room this page deliberately left closed.
  // `protocolMismatched` additionally blocks any further message delivery or
  // reconnect attempts once an incompatible server protocol is detected, so a
  // stale browser tab never spin-loops trying to reconnect.
  let closedByCaller = false;
  let frozen = false;
  let protocolMismatched = false;

  function closeSocket() {
    if (closedByCaller) return;
    closedByCaller = true;
    page?.removeEventListener?.('pagehide', onPageHide);
    page?.removeEventListener?.('pageshow', onPageShow);
    ws.close();
  }

  ws.addEventListener('open', () => {
    if (protocolMismatched || closedByCaller) return;
    const helloMsg = {
      type: 'hello',
      protocolVersion: PROTOCOL_VERSION,
      // The racerId doubles as the reconnect credential: presenting it is what
      // proves this browser owns its seat in the room. Client → server only.
      playerId: getOrCreateRacerId(),
      // The guest name to seat under. A signed-in socket is seated under its
      // username instead, which the room reads from the session, not from here.
      handle: getGuestHandle(),
      // deviceId is stamped onto every hello so DOs (private + public) can
      // attribute race_results. Fall back to the local helper if the caller
      // didn't pass one through the constructor.
      deviceId: deviceId ?? getOrCreateDeviceId(),
      ...(mode === 'public' && { difficulty }),
    };
    ws.send(JSON.stringify(helloMsg));
    for (const l of openListeners) l();
  });

  ws.addEventListener('close', () => {
    if (closedByCaller || protocolMismatched || frozen) return;
    for (const l of closeListeners) l();
  });

  ws.addEventListener('message', (e) => {
    let msg;
    try { msg = JSON.parse(e.data); } catch { return; }
    if (protocolMismatched) return;
    const proto = checkServerProtocolMessage(msg);
    if (proto.mismatch) {
      protocolMismatched = true;
      closeSocket();
      for (const l of listeners) l(msg);
      return;
    }
    if (msg.type === 'hello-ack') {
      if (typeof msg.playerId === 'string') myPlayerId = msg.playerId;
      // A username is the account's name, not this browser's guest handle:
      // keeping it would carry it into rooms after signing out.
      if (msg.handle && !msg.handleFromAccount) setStoredHandle(msg.handle);
    }
    if (msg.type === 'handle-changed') {
      if (myPlayerId != null && msg.playerId === myPlayerId) setStoredHandle(msg.handle);
    }
    for (const l of listeners) l(msg);
  });

  // Back/forward cache. Following a link or typing an address freezes this
  // page with its socket still open, so the room never sees a close: the seat
  // stays connected, its grace never starts, and a racer who left is never
  // dropped. Close on the way into the cache, which the room treats like any
  // dropped connection, and reconnect on the way back out, which reclaims the
  // seat (and drains a race's catch-up batch) exactly as after a network drop.
  // A page that is really unloading (persisted false) closes its socket anyway.
  function onPageHide(e) {
    if (!e.persisted || closedByCaller) return;
    frozen = true;
    ws.close();
  }
  function onPageShow(e) {
    if (!e.persisted || !frozen || closedByCaller) return;
    frozen = false;
    ws.reconnect();
  }
  page?.addEventListener?.('pagehide', onPageHide);
  page?.addEventListener?.('pageshow', onPageShow);

  return {
    on(handler) {
      listeners.add(handler);
      return () => listeners.delete(handler);
    },
    onOpen(handler) {
      openListeners.add(handler);
      return () => openListeners.delete(handler);
    },
    onClose(handler) {
      closeListeners.add(handler);
      return () => closeListeners.delete(handler);
    },
    send(msg) {
      if (protocolMismatched) return;
      ws.send(JSON.stringify(msg));
    },
    close() {
      closeSocket();
    },
    // A fresh upgrade on the same client: the open handler above says hello
    // again, so everything subscribed takes the new snapshot in place.
    reconnect() {
      if (protocolMismatched || closedByCaller) return;
      ws.reconnect();
    },
    get readyState() {
      return ws.readyState;
    },
  };
}
