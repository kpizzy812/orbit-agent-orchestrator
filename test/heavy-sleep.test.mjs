// A heavy task asleep until a limit reset holds no slot of the server; waking, it takes one again.
process.env.ORBIT_LANG = 'en';
import test from 'node:test';
import assert from 'node:assert/strict';
const { createOrchestra } = await import('../src/orchestra/orchestra.mjs');
const { holdEntry, runLimitTick, limitStore } = await import('../src/bot/limit-queue.mjs');

test('a sleeping session frees its heavy slot and takes it again when it wakes', async () => {
  const sent = [], sleeping = [];
  const state = { onboarding: { step: 'done' } };
  const bus = createOrchestra({ state, owner: 42, save() {}, maxHeavy: () => 1, agents: () => ['claude'], projects: () => ['app'], sessions: () => [],
    memory: { context: () => '' }, submit: (dest, text, meta) => { sent.push({ text, meta }); return { queued: false }; }, sleepingTasks: () => sleeping });
  bus.configure({ chatId: -100, threadId: 7, agent: 'claude' });
  const delegate = text => bus.tool({ generation: state.orchestra.generation, leader: true }, { action: 'delegate', project: 'app', agent: 'claude', text, heavy: true });
  await delegate('first');
  const first = { orchestra: sent[0].meta };
  assert.equal(bus.wakeSlot(first), false, 'the only slot is its own while it is awake');
  sleeping.push(first);
  const second = await delegate('second');
  assert.equal(second.queued, false, 'the slot of the sleeping task is free');
  assert.equal(bus.wakeSlot(first), false, 'no room to wake up yet');
  await bus.dropped({ orchestra: sent[1].meta, projectKey: 'app', agentId: 'claude', prompt: 'second' }, 'stopped');
  assert.equal(bus.wakeSlot(first), true);
  assert.equal(bus.wakeSlot({ orchestra: { watchId: 'light' } }), true, 'an ordinary task never waits for a slot');
  sleeping.length = 0;
  assert.equal((await delegate('third')).queued, true, 'awake again, it holds the slot');
});

test('a resume put off for lack of room is not a failed try', async () => {
  const state = {};
  const at = Date.now();
  holdEntry(state, { id: 't1', jobKey: 'k', chatId: 1, agentId: 'codex', prompt: 'p' }, { until: at - 1, limitKind: 'usage', source: 'event', kind: 'task' });
  for (const entry of Object.values(limitStore(state).entries)) entry.readyAt = at;
  for (let i = 0; i < 5; i++) {
    for (const entry of Object.values(limitStore(state).entries)) entry.readyAt = at;
    limitStore(state).nextWaveAt = 0;
    await runLimitTick(state, { probe: async () => ({ ok: true }), resume: async () => ({ busy: true }) }, at);
  }
  const [entry] = Object.values(limitStore(state).entries);
  assert.equal(entry.status, 'waiting');
  assert.ok(!entry.tries);
});

test('a woken heavy task may take a slot on another host while this server is full', async () => {
  const sent = [], sleeping = [];
  let room = 0;
  const state = { onboarding: { step: 'done' } };
  const bus = createOrchestra({ state, owner: 42, save() {}, maxHeavy: () => 1, agents: () => ['claude'], projects: () => ['app'], sessions: () => [],
    memory: { context: () => '' }, submit: (dest, text, meta) => { sent.push({ text, meta }); return { queued: false }; }, sleepingTasks: () => sleeping,
    hostSlots: { busy: () => 0, free: () => room } });
  bus.configure({ chatId: -100, threadId: 7, agent: 'claude' });
  const delegate = text => bus.tool({ generation: state.orchestra.generation, leader: true }, { action: 'delegate', project: 'app', agent: 'claude', text, heavy: true });
  await delegate('first');
  const first = { orchestra: sent[0].meta };
  sleeping.push(first);
  await delegate('second');
  assert.equal(bus.wakeSlot(first), false, 'this server is full and no host has room');
  room = 1;
  assert.equal(bus.wakeSlot(first), true);
});
