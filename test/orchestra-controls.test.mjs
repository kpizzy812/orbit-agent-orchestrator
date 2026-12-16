import test from 'node:test';
import assert from 'node:assert/strict';
import { createOrchestra } from '../src/orchestra/orchestra.mjs';
import { validateDelegateModel } from '../src/agents/agents.mjs';

function fixture(sessions = []) {
  const state = { onboarding: { step: 'done' } };
  const tasks = [], cards = [];
  const bus = createOrchestra({ state, owner: 42, save() {}, agents: () => ['agy', 'claude', 'codex'],
    projects: () => ['app'], sessions: () => sessions, memory: { context: () => '' },
    notifyApproval: async a => { cards.push(a); return { message_id: 9 }; },
    submit: (dest, prompt, meta) => tasks.push({ prompt, dest, orchestra: meta }) });
  bus.configure({ chatId: -100, threadId: 7, agent: 'agy' });
  const leader = extra => ({ generation: state.orchestra.generation, leader: true, ...extra });
  return { state, tasks, cards, bus, leader };
}
// Route of the orchestrator woken by an async worker report (see finish()).
const callback = { automatic: true, from: 'w1', noForward: true, chain: ['orchestrator', 'w1', 'x', 'y', 'z'] };

test('leader may file an approval from an async callback and the card goes to the orchestrator topic', async () => {
  const { tasks, cards, bus, leader } = fixture([{ id: 'w1', project: 'app', agent: 'agy' }]);
  const route = leader(callback);
  const r = await bus.tool(route, { action: 'send', target: 'w1', text: 'deploy app', approval: 'Deploy app to prod' });
  assert.equal(r.status, 'pending');
  assert.equal(tasks.length, 0);
  assert.equal(cards[0].chatId, -100);
  assert.equal(cards[0].threadId, 7);
  assert.deepEqual(cards[0].meta.chain, ['orchestrator']);
  const d = await bus.tool(route, { action: 'delegate', project: 'app', agent: 'agy', text: 'deploy', approval: 'Deploy app' });
  assert.equal(d.status, 'pending');
  await bus.approvals.decide(r.id, true, 42);
  assert.equal(tasks.length, 1);
});

test('leader may send and delegate from an async callback with a long chain; approval safeguards remain', async () => {
  const { tasks, bus, leader } = fixture([{ id: 'w1', project: 'app', agent: 'agy' }]);
  const route = leader(callback);
  const r = await bus.tool(route, { action: 'send', target: 'w1', text: 'go' });
  assert.ok(r);
  const d = await bus.tool(route, { action: 'delegate', project: 'app', agent: 'agy', text: 'go' });
  assert.ok(d);
  assert.equal(tasks.length, 2);
  // Leader hops start a fresh chain rooted at the leader, not the callback's long one.
  assert.deepEqual(tasks.map(t => t.orchestra.chain), [['orchestrator'], ['orchestrator']]);
  await assert.rejects(bus.tool(route, { action: 'send', target: 'w1', text: 'go', approval: 'x'.repeat(241) }));
  await assert.rejects(bus.tool(route, { action: 'send', target: 'w1', text: 'go', approval: ' ' }));
  await assert.rejects(bus.tool(leader({ ...callback, workerNotice: true }), { action: 'send', target: 'w1', text: 'go', approval: 'Deploy' }), /approval|notification/i);
  await assert.rejects(bus.tool(leader({ ...callback, workerNotice: true }), { action: 'send', target: 'w1', text: 'go' }), /notification/i);
  await assert.rejects(bus.tool({ generation: route.generation, projectKey: 'app', convId: 'w1', noForward: true }, { action: 'send', target: 'orchestrator', text: 'go', approval: 'Deploy' }), /Only the orchestrator/);
  assert.equal(tasks.length, 2);
});

test('worker-to-worker send keeps anti-loop rules: noForward, cycles and depth ceiling', async () => {
  const { tasks, state, bus } = fixture([
    { id: 'w1', project: 'app', agent: 'agy' }, { id: 'w2', project: 'app', agent: 'agy' }, { id: 'w3', project: 'app', agent: 'agy' }]);
  state.orchestra.peers = 'on';
  const worker = extra => ({ generation: state.orchestra.generation, projectKey: 'app', convId: 'w1', ...extra });
  const send = (route, target = 'w2') => bus.tool(route, { action: 'send', target, text: 'go' });
  // Healthy hop: chain grows by the sender.
  await send(worker({ chain: ['orchestrator'] }));
  assert.deepEqual(tasks.at(-1).orchestra.chain, ['orchestrator', 'w1']);
  // Cycle back into the chain is refused, however short the chain is.
  await assert.rejects(send(worker({ chain: ['w2'] })), /Circular/);
  // noForward routes cannot fan out.
  await assert.rejects(send(worker({ noForward: true })), /chain limit/);
  // Ceiling is 16 now (was 4) but still finite.
  const ids = n => Array.from({ length: n }, (_, i) => `h${i}`);
  await send(worker({ chain: ids(15) }), 'w3');
  assert.equal(tasks.at(-1).orchestra.chain.length, 16);
  await assert.rejects(send(worker({ chain: ids(16) }), 'w3'), /chain limit/);
  await assert.rejects(bus.tool(worker({ chain: ['orchestrator'] }), { action: 'delegate', project: 'app', agent: 'agy', text: 'go' }), /Delegation is only possible/);
});

test('sessions show model and effort with defaults', async () => {
  const { bus, leader } = fixture([
    { id: 'a', project: 'app', agent: 'agy', model: 'gemini-pro', effort: 'high' },
    { id: 'b', project: 'app', agent: 'claude' },
  ]);
  const { sessions } = await bus.tool(leader(), { action: 'sessions' });
  assert.deepEqual(sessions.map(x => [x.id, x.model, x.effort]), [['a', 'gemini-pro', 'high'], ['b', 'default', 'default']]);
  assert.ok(bus.context({ orchestra: { leader: true } }, '').includes('"model":"gemini-pro"'));
  assert.ok(bus.context({ orchestra: { leader: true } }, '').includes('model'));
});

test('delegate model reaches a new session, is validated, and is not accepted for send', async () => {
  const { tasks, bus, leader } = fixture([{ id: 'a', project: 'app', agent: 'agy' }]);
  await bus.tool(leader(), { action: 'delegate', project: 'app', agent: 'claude', text: 'review', model: 'claude-opus-5-5' });
  assert.equal(tasks[0].orchestra.model, 'claude-opus-5-5');
  assert.equal(tasks[0].dest.id, null);
  await bus.tool(leader(), { action: 'delegate', project: 'app', agent: 'claude', text: 'review' });
  assert.equal('model' in tasks[1].orchestra, false);
  for (const model of ['--evil', 'a b', '', 'x'.repeat(81), 'a;rm', 5, null]) {
    await assert.rejects(bus.tool(leader(), { action: 'delegate', project: 'app', agent: 'agy', text: 't', model }), /model/);
  }
  await assert.rejects(bus.tool(leader(), { action: 'send', target: 'a', text: 't', model: 'x' }), /only available in delegate/);
  assert.equal(tasks.length, 2);
  validateDelegateModel(undefined);
});
