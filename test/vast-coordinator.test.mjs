import test from 'node:test';
import assert from 'node:assert/strict';
import { createVastCoordinator } from '../src/vast/vast-coordinator.mjs';

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('Vast coordinator starts once, notifies the initiating topic, and selects Vast', async () => {
  let saved = null;
  const notices = [], selected = [];
  const service = { start: async () => ({ gpu: 'RTX', dph_now: 1.4 }), stop: async () => {} };
  const coordinator = createVastCoordinator({
    read: () => saved, write: (next) => { saved = next; }, service,
    notify: async (...args) => { notices.push(args); },
    select: (...args) => { selected.push(args); },
  });
  const phase = await coordinator.start({ chatId: -100, threadId: 42 }, 'coder');
  assert.equal(phase, 'starting');
  await tick();
  assert.equal(saved.phase, 'ready');
  assert.equal(selected.length, 1);
  assert.deepEqual(notices[0].slice(0, 2), [-100, 42]);
  assert.match(notices[0][2], /ready/i);
});

test('Vast coordinator rejects switching preset and suppresses stale ready push after stop', async () => {
  let saved = null, finish;
  const notices = [];
  const service = {
    start: () => new Promise((resolve) => { finish = resolve; }),
    stop: async () => {},
  };
  const coordinator = createVastCoordinator({
    read: () => saved, write: (next) => { saved = next; }, service,
    notify: async (...args) => { notices.push(args); }, select: () => {},
  });
  await coordinator.start({ chatId: 1, threadId: 0 }, 'coder');
  await assert.rejects(coordinator.start({ chatId: 1, threadId: 0 }, 'eco'), /already running/i);
  await coordinator.stop();
  finish({ gpu: 'late' });
  await tick();
  assert.equal(saved, null);
  assert.equal(notices.length, 0);
});
