import { describe, it, expect } from "vitest";
import { env, runInDurableObject } from "cloudflare:test";
import {
  PROTOCOL_VERSION,
  MIN_PROTOCOL_VERSION,
  PROTOCOL_MISMATCH_CODE,
} from "../public/src/protocol.js";
import { ADMISSION_HEADER } from "./admission-pass.js";

function makeConn(extraState = {}) {
  const sent = [];
  let closed = false;
  let closeReason = null;
  let state = { hasAdmissionPass: true, ...extraState };
  return {
    id: "conn-" + crypto.randomUUID(),
    get state() { return state; },
    setState(s) { state = s; },
    send(raw) { sent.push(JSON.parse(raw)); },
    close(_code, reason) { closed = true; closeReason = reason; },
    get sent() { return sent; },
    get closed() { return closed; },
    get closeReason() { return closeReason; },
  };
}

function connectionIterator(list) {
  return (function* () {
    for (const c of list) yield c;
  })();
}

async function withPrivateRoom(name, fn) {
  const stub = env.RaceRoom.get(env.RaceRoom.idFromName(name));
  return runInDurableObject(stub, async (room) => {
    if (!room.state) await room.onStart();
    return fn(room);
  });
}

async function withPublicRoom(name, fn) {
  const stub = env.PublicRaceRoom.get(env.PublicRaceRoom.idFromName(name));
  return runInDurableObject(stub, async (room) => {
    if (!room.state) await room.onStart();
    room.releaseLobby = async () => {};
    return fn(room);
  });
}

describe("RaceRoom — protocol version handshake", () => {
  it("stamps protocolVersion and minProtocolVersion on state and hello-ack, and accepts matching hello", async () => {
    await withPrivateRoom("proto-priv-match-" + crypto.randomUUID(), async (room) => {
      const conn = makeConn();
      room.getConnections = () => connectionIterator([conn]);

      await room.onConnect(conn, {
        request: new Request("https://racer.test/parties/race-room/x", {
          headers: { [ADMISSION_HEADER]: "fresh" },
        }),
      });
      const initialState = conn.sent.find((m) => m.type === "state");
      expect(initialState.protocolVersion).toBe(PROTOCOL_VERSION);
      expect(initialState.minProtocolVersion).toBe(MIN_PROTOCOL_VERSION);

      await room.handleHello(conn, {
        type: "hello",
        protocolVersion: PROTOCOL_VERSION,
        playerId: crypto.randomUUID(),
        handle: "WebClient",
        deviceId: "dev-web",
      });

      expect(conn.closed).toBe(false);
      expect(conn.sent.some((m) => m.type === "error")).toBe(false);
      const ack = conn.sent.find((m) => m.type === "hello-ack");
      expect(ack).toBeTruthy();
      expect(ack.protocolVersion).toBe(PROTOCOL_VERSION);
      expect(ack.minProtocolVersion).toBe(MIN_PROTOCOL_VERSION);
      expect(room.state.players).toHaveLength(1);
    });
  });

  it("accepts hello with missing or null protocolVersion for native mobile backwards-compatibility", async () => {
    await withPrivateRoom("proto-priv-mobile-" + crypto.randomUUID(), async (room) => {
      // Even if the server later bumps its required version, an omitted
      // protocolVersion from an existing native mobile client stays compatible.
      room.protocolVersion = PROTOCOL_VERSION + 1;
      room.minProtocolVersion = PROTOCOL_VERSION + 1;

      const omittedConn = makeConn();
      const nullConn = makeConn();
      room.getConnections = () => connectionIterator([omittedConn, nullConn]);

      await room.handleHello(omittedConn, {
        type: "hello",
        playerId: crypto.randomUUID(),
        handle: "FlutterOmitted",
        deviceId: "dev-flutter-1",
      });
      await room.handleHello(nullConn, {
        type: "hello",
        protocolVersion: null,
        playerId: crypto.randomUUID(),
        handle: "FlutterNull",
        deviceId: "dev-flutter-2",
      });

      expect(omittedConn.closed).toBe(false);
      expect(omittedConn.sent.some((m) => m.type === "error")).toBe(false);
      expect(omittedConn.sent.find((m) => m.type === "hello-ack")).toBeTruthy();

      expect(nullConn.closed).toBe(false);
      expect(nullConn.sent.some((m) => m.type === "error")).toBe(false);
      expect(nullConn.sent.find((m) => m.type === "hello-ack")).toBeTruthy();

      expect(room.state.players).toHaveLength(2);
    });
  });

  it("rejects explicitly mismatched protocolVersion with PROTOCOL_MISMATCH and closes the socket", async () => {
    await withPrivateRoom("proto-priv-mismatch-" + crypto.randomUUID(), async (room) => {
      room.protocolVersion = 2;
      room.minProtocolVersion = 2;

      for (const badVersion of [0, 1, 3, "2", 1.5]) {
        const conn = makeConn();
        room.getConnections = () => connectionIterator([conn]);
        await room.handleHello(conn, {
          type: "hello",
          protocolVersion: badVersion,
          playerId: crypto.randomUUID(),
          handle: "StaleTab",
          deviceId: "dev-stale",
        });

        const err = conn.sent.find((m) => m.type === "error");
        expect(err).toMatchObject({
          type: "error",
          code: PROTOCOL_MISMATCH_CODE,
          protocolVersion: 2,
          minProtocolVersion: 2,
        });
        expect(conn.closed).toBe(true);
        expect(conn.sent.some((m) => m.type === "hello-ack")).toBe(false);
      }

      expect(room.state.players).toHaveLength(0);
    });
  });
});

describe("PublicRaceRoom — protocol version handshake", () => {
  it("accepts matching and omitted (mobile) hello, and rejects mismatched hello ahead of room gates", async () => {
    await withPublicRoom("m-proto-pub-" + crypto.randomUUID(), async (room) => {
      const mobileConn = makeConn();
      const webConn = makeConn();
      room.getConnections = () => connectionIterator([mobileConn, webConn]);

      // Native mobile client without protocolVersion
      await room.handleHello(mobileConn, {
        type: "hello",
        playerId: crypto.randomUUID(),
        handle: "MobileRacer",
        difficulty: "medium",
        deviceId: "dev-mobile",
      });
      expect(mobileConn.closed).toBe(false);
      expect(mobileConn.sent.find((m) => m.type === "hello-ack")).toBeTruthy();

      // Web client with matching protocolVersion
      await room.handleHello(webConn, {
        type: "hello",
        protocolVersion: PROTOCOL_VERSION,
        playerId: crypto.randomUUID(),
        handle: "WebRacer",
        difficulty: "medium",
        deviceId: "dev-web",
      });
      expect(webConn.closed).toBe(false);
      expect(webConn.sent.find((m) => m.type === "hello-ack")).toBeTruthy();

      const deadlineBefore = room.state.autoStartDeadline;

      // Stale web tab with an older explicit version
      const staleConn = makeConn();
      await room.handleHello(staleConn, {
        type: "hello",
        protocolVersion: PROTOCOL_VERSION - 1,
        playerId: crypto.randomUUID(),
        handle: "StaleTab",
        difficulty: "medium",
        deviceId: "dev-stale",
      });
      expect(staleConn.sent.find((m) => m.type === "error")).toMatchObject({
        type: "error",
        code: PROTOCOL_MISMATCH_CODE,
        protocolVersion: PROTOCOL_VERSION,
        minProtocolVersion: MIN_PROTOCOL_VERSION,
      });
      expect(staleConn.closed).toBe(true);
      expect(room.state.players).toHaveLength(2);
      expect(room.state.autoStartDeadline).toBe(deadlineBefore);

      // Even after the match finishes, a stale client still gets PROTOCOL_MISMATCH
      // rather than MATCH_OVER so the tab prompts to reload.
      room.state.state = "finished";
      const lateStale = makeConn();
      await room.handleHello(lateStale, {
        type: "hello",
        protocolVersion: PROTOCOL_VERSION + 5,
        playerId: crypto.randomUUID(),
        handle: "LateStale",
        difficulty: "medium",
        deviceId: "dev-late-stale",
      });
      expect(lateStale.sent.find((m) => m.type === "error")?.code).toBe(PROTOCOL_MISMATCH_CODE);
      expect(lateStale.closed).toBe(true);
    });
  });
});
