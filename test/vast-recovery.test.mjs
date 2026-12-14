import test from 'node:test';
import assert from 'node:assert/strict';
import { recoveryEntries } from '../src/gateway/gateway-policy.mjs';

test('only admin startup of Vast wakes a worker after gateway restart', () => {
  const state = { jobs: {}, loops: {}, vastSession: { phase: 'starting', chatId: -100, threadId: 7 } };
  assert.deepEqual(recoveryEntries(state, true), [{ active: { chatId: -100 } }]);
  assert.deepEqual(recoveryEntries(state, false), []);
  assert.deepEqual(recoveryEntries({ ...state, vastSession: { phase: 'ready', chatId: -100 } }, true), []);
});
