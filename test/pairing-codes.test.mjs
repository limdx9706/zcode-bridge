import test from 'node:test';
import assert from 'node:assert/strict';
import { createPairingCodes } from '../hub/pairing-codes.mjs';

test('code is random, one-time and invalid guesses do not consume it', () => {
  const store = createPairingCodes(); const first = store.issue(); const second = store.issue();
  assert.notEqual(first.code, second.code);
  assert.equal(store.redeem('invalid'), false);
  assert.equal(store.redeem(first.code), true);
  assert.equal(store.redeem(first.code), false);
  assert.equal(store.redeem(second.code), true);
});
test('codes expire and outstanding requests are bounded', () => {
  let time = 100; const store = createPairingCodes({ now: () => time, ttlMs: 1000, maxOutstanding: 1 });
  const { code } = store.issue();
  assert.throws(() => store.issue(), /pairing-capacity/);
  time += 1000;
  assert.equal(store.redeem(code), false);
  assert.ok(store.issue().code);
});
