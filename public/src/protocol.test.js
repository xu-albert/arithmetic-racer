import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  PROTOCOL_VERSION,
  MIN_PROTOCOL_VERSION,
  PROTOCOL_MISMATCH_CODE,
  isClientProtocolCompatible,
  checkServerProtocolMessage,
  createProtocolMismatchLatch,
} from './protocol.js';

describe('isClientProtocolCompatible (server-side hello gate)', () => {
  test('accepts the current PROTOCOL_VERSION', () => {
    assert.equal(isClientProtocolCompatible(PROTOCOL_VERSION), true);
    assert.equal(Number.isInteger(PROTOCOL_VERSION), true);
    assert.equal(Number.isInteger(MIN_PROTOCOL_VERSION), true);
  });

  test('treats missing/null protocolVersion as compatible for native mobile clients', () => {
    assert.equal(isClientProtocolCompatible(undefined), true);
    assert.equal(isClientProtocolCompatible(null), true);
    // Even after a future server bump, omitted hello.protocolVersion remains compatible.
    assert.equal(isClientProtocolCompatible(undefined, { minVersion: 2, maxVersion: 2 }), true);
    assert.equal(isClientProtocolCompatible(null, { minVersion: 2, maxVersion: 2 }), true);
  });

  test('rejects explicitly provided older, newer, or non-integer protocolVersion values', () => {
    assert.equal(isClientProtocolCompatible(0), false);
    assert.equal(isClientProtocolCompatible(PROTOCOL_VERSION + 1), false);
    assert.equal(isClientProtocolCompatible('1'), false);
    assert.equal(isClientProtocolCompatible(1.5), false);
    assert.equal(isClientProtocolCompatible(Number.NaN), false);
    assert.equal(isClientProtocolCompatible(true), false);
  });

  test('honors a custom [minVersion, maxVersion] window', () => {
    assert.equal(isClientProtocolCompatible(1, { minVersion: 2, maxVersion: 2 }), false);
    assert.equal(isClientProtocolCompatible(2, { minVersion: 2, maxVersion: 2 }), true);
    assert.equal(isClientProtocolCompatible(1, { minVersion: 1, maxVersion: 2 }), true);
    assert.equal(isClientProtocolCompatible(2, { minVersion: 1, maxVersion: 2 }), true);
    assert.equal(isClientProtocolCompatible(3, { minVersion: 1, maxVersion: 2 }), false);
  });
});

describe('checkServerProtocolMessage (client-side mismatch detection)', () => {
  test('accepts matching protocolVersion on state and hello-ack', () => {
    assert.equal(
      checkServerProtocolMessage({ type: 'state', protocolVersion: 1, minProtocolVersion: 1 }, 1).mismatch,
      false,
    );
    assert.equal(
      checkServerProtocolMessage({ type: 'hello-ack', protocolVersion: 1, minProtocolVersion: 1 }, 1).mismatch,
      false,
    );
  });

  test('treats server frames without version fields as compatible (rolling deploy)', () => {
    assert.equal(checkServerProtocolMessage({ type: 'state', state: {} }, 1).mismatch, false);
    assert.equal(checkServerProtocolMessage({ type: 'hello-ack', playerId: 'p-1' }, 1).mismatch, false);
  });

  test('accepts client inside a multi-version server compatibility range', () => {
    assert.equal(
      checkServerProtocolMessage({ type: 'state', protocolVersion: 2, minProtocolVersion: 1 }, 1).mismatch,
      false,
    );
    assert.equal(
      checkServerProtocolMessage({ type: 'hello-ack', protocolVersion: 2, minProtocolVersion: 1 }, 2).mismatch,
      false,
    );
  });

  test('detects explicit PROTOCOL_MISMATCH error from server', () => {
    const res = checkServerProtocolMessage({
      type: 'error',
      code: PROTOCOL_MISMATCH_CODE,
      message: 'Please reload.',
      protocolVersion: 2,
      minProtocolVersion: 2,
    }, 1);
    assert.deepEqual(res, {
      mismatch: true,
      serverVersion: 2,
      minServerVersion: 2,
      message: 'Please reload.',
    });
  });

  test('ignores unrelated error codes', () => {
    assert.equal(
      checkServerProtocolMessage({ type: 'error', code: 'ROOM_FULL', message: 'Full' }, 1).mismatch,
      false,
    );
  });

  test('detects server announcing a higher minProtocolVersion on state or hello-ack', () => {
    const fromState = checkServerProtocolMessage({
      type: 'state',
      protocolVersion: 2,
      minProtocolVersion: 2,
      state: {},
    }, 1);
    assert.equal(fromState.mismatch, true);
    assert.equal(fromState.serverVersion, 2);
    assert.equal(fromState.minServerVersion, 2);

    const fromAck = checkServerProtocolMessage({
      type: 'hello-ack',
      protocolVersion: 3,
      minProtocolVersion: 2,
    }, 1);
    assert.equal(fromAck.mismatch, true);
    assert.equal(fromAck.serverVersion, 3);
    assert.equal(fromAck.minServerVersion, 2);
  });

  test('detects server announcing a different protocolVersion without a min range or rolled back below client', () => {
    assert.equal(
      checkServerProtocolMessage({ type: 'state', protocolVersion: 2 }, 1).mismatch,
      true,
    );
    assert.equal(
      checkServerProtocolMessage({ type: 'state', protocolVersion: 1, minProtocolVersion: 1 }, 2).mismatch,
      true,
    );
  });
});

describe('createProtocolMismatchLatch', () => {
  test('closes the socket before invoking onMismatch and fires only once', () => {
    const order = [];
    const handle = createProtocolMismatchLatch({
      close: () => order.push('close'),
      onMismatch: (info) => order.push(['mismatch', info.serverVersion]),
      clientVersion: 1,
    });

    assert.equal(handle({ type: 'state', protocolVersion: 1, minProtocolVersion: 1 }), false);
    assert.deepEqual(order, []);

    assert.equal(handle({ type: 'state', protocolVersion: 2, minProtocolVersion: 2 }), true);
    assert.equal(handle({ type: 'error', code: PROTOCOL_MISMATCH_CODE, protocolVersion: 2 }), true);

    assert.deepEqual(order, ['close', ['mismatch', 2]]);
  });
});
