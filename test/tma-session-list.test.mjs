import test from 'node:test';
import assert from 'node:assert/strict';
import { tidySessions, relayTitle, isGenericRelay } from '../src/miniapp/session-list.mjs';

const s = (id, title, extra = {}) => ({ id, project: 'p', agent: 'claude', title, updatedAt: Number(id.replace(/\D/g, '')) || 1, steps: 0, running: false, ...extra });

test('dozens of identical relayed rows without a topic disappear; real chats stay', () => {
  const list = [s('a1', 'Fix the login'), ...Array.from({ length: 30 }, (_, i) => s(`c${i + 10}`, '↪ orchestrator'))];
  assert.deepEqual(tidySessions(list).map(x => x.id), ['a1']);
});

test('a running relayed row stays even without a topic; one with work stays too', () => {
  const list = [s('r1', '↪ orchestrator', { running: true }), s('w1', '↪ orchestrator', { steps: 4 })];
  assert.deepEqual(tidySessions(list).map(x => x.id).sort(), ['r1', 'w1']);
});

test('the same relayed request is listed once, the newest one; different requests stay', () => {
  const list = [s('x1', '↪ run the tests'), s('x3', '↪ run the tests'), s('x2', '↪ update the docs')];
  assert.deepEqual(tidySessions(list).map(x => x.id), ['x3', 'x2'].sort((a, b) => list.findIndex(i => i.id === a) - list.findIndex(i => i.id === b)));
});

test('the order of the incoming list is kept', () => {
  const list = [s('a2', 'Two'), s('a9', 'Nine'), s('a5', '↪ topic one')];
  assert.deepEqual(tidySessions(list).map(x => x.id), ['a2', 'a9', 'a5']);
});

test('a relayed title carries the topic of the request; empty text falls back to the sender', () => {
  assert.equal(relayTitle('orchestrator', '  Run   the\ntests  now '), '↪ Run the tests now');
  assert.equal(relayTitle('orchestrator', '   '), '↪ orchestrator');
  assert.equal(relayTitle('o', 'x'.repeat(200)).length, 72);
  assert.equal(isGenericRelay('↪ orchestrator'), true);
  assert.equal(isGenericRelay('↪ run the tests'), false);
});
