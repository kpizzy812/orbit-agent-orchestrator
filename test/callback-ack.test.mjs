process.env.ORBIT_LANG = 'en';
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { createAckGuard } from '../src/gateway/callback-ack.mjs';

test('a tap the worker never answers is answered by the gateway after the delay', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const sent = [];
    const guard = createAckGuard({ send: async (id) => { sent.push(id); }, delayMs: 500 });
    guard.expect('stalled');
    mock.timers.tick(499);
    assert.deepEqual(sent, []);
    mock.timers.tick(1);
    await Promise.resolve(); await Promise.resolve();
    assert.deepEqual(sent, ['stalled']);
    assert.equal(guard.size, 0);
  } finally { mock.timers.reset(); }
});

test('a tap the worker answers in time is left alone, a failing send does not throw', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const sent = [];
    const guard = createAckGuard({ send: async (id) => { sent.push(id); throw new Error('query is too old'); }, delayMs: 500 });
    guard.expect('fast'); guard.expect('fast'); guard.expect('slow');
    assert.equal(guard.size, 2);
    guard.answered('fast');
    guard.answered('unknown');
    mock.timers.tick(600);
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    assert.deepEqual(sent, ['slow']);
  } finally { mock.timers.reset(); }
});
