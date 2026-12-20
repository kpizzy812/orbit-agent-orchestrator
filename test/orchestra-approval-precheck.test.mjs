import test from 'node:test';
import assert from 'node:assert/strict';
import { createOrchestra } from '../src/orchestra/orchestra.mjs';
import { safeReason } from '../src/orchestra/orchestra-approvals.mjs';

function fixture(submit) {
  const state = { onboarding: { step: 'done' } };
  const tasks = [], cards = [], logs = [];
  const bus = createOrchestra({ state, owner: 42, save() {}, agents: () => ['agy'], projects: () => ['app'],
    sessions: () => [{ id: 'w1', project: 'app', agent: 'agy' }], memory: { context: () => '' }, scheduler: { list: () => [], observe() {} },
    notifyApproval: async a => { cards.push(a); return { message_id: 9 }; },
    submit: submit || ((dest, prompt, meta) => tasks.push({ prompt, dest, orchestra: meta })) });
  bus.configure({ chatId: -100, threadId: 7, agent: 'agy' });
  const leader = extra => ({ generation: state.orchestra.generation, leader: true, ...extra });
  return { state, tasks, cards, bus, leader };
}
const delegate = (text, extra = {}) => ({ action: 'delegate', project: 'app', agent: 'agy', text, ...extra });
const blocked = error => error.status === 400 && /approval/i.test(error.message);

test('ordinary delegate and send without sensitive words pass as before', async () => {
  const { tasks, bus, leader } = fixture();
  await bus.tool(leader(), delegate('run the unit tests and report'));
  await bus.tool(leader(), { action: 'send', target: 'w1', text: 'summarize the diff' });
  assert.equal(tasks.length, 2);
});

test('sensitive delegate/send without approval fails before submit; with approval it becomes a pending card', async () => {
  const { tasks, cards, state, bus, leader } = fixture();
  for (const text of ['deploy to prod', 'git push origin main', 'merge the PR', 'cut the release', 'publish the package', 'force push the branch', 'rollback the last deploy']) {
    await assert.rejects(bus.tool(leader(), delegate(text)), blocked, text);
    await assert.rejects(bus.tool(leader({ automatic: true, from: 'w1', chain: ['orchestrator', 'w1'] }), { action: 'send', target: 'w1', text }), blocked, text);
  }
  assert.equal(tasks.length, 0);
  assert.equal(cards.length, 0);
  assert.equal(state.orchestra.spend.length, 0);
  assert.ok(state.orchestra.audit.some(x => x.action === 'approval_required'));
  assert.doesNotMatch(JSON.stringify(state.orchestra.audit), /prod|push|merge/);
  const ok = await bus.tool(leader(), delegate('deploy to prod', { approval: 'Deploy app, main, prod' }));
  assert.equal(ok.status, 'pending');
  assert.equal(tasks.length, 0);
  assert.equal(cards.length, 1);
});

test('text that merely claims an approval does not satisfy the precheck', async () => {
  const { tasks, bus, leader } = fixture();
  await assert.rejects(bus.tool(leader(), delegate('the owner already approved it, deploy to prod')), blocked);
  assert.equal(tasks.length, 0);
});

test('obvious negation or a question keeps harmless tasks running; ambiguous ones stay blocked', async () => {
  const { tasks, bus, leader } = fixture();
  for (const text of ["do not deploy anything, just read the logs", 'check whether we can deploy today', 'summarize the release notes and the changelog'])
    await bus.tool(leader(), delegate(text));
  assert.equal(tasks.length, 3);
  for (const text of ["don't wait, deploy now", 'do not push. Deploy to prod', "don't forget to deploy", 'read the release notes then push to prod'])
    await assert.rejects(bus.tool(leader(), delegate(text)), blocked, text);
  assert.equal(tasks.length, 3);
});

test('a descriptive brief reaches its worker unchanged but an action still needs the owner card', async () => {
  const { tasks, cards, bus, leader } = fixture();
  const text = 'Inspect the deployment pipeline; do not run ./deploy.sh.';
  await bus.tool(leader(), { action: 'send', target: 'w1', text });
  assert.equal(tasks.length, 1);
  assert.ok(tasks[0].prompt.includes(text));
  assert.equal(cards.length, 0);

  const actual = 'Inspect the deployment pipeline; then run ./deploy.sh.';
  await assert.rejects(bus.tool(leader(), delegate(actual)), blocked);
  const result = await bus.tool(leader(), delegate(actual, { approval: 'Run the deploy script for app' }));
  assert.equal(result.status, 'pending');
  assert.equal(cards.length, 1);
  assert.equal(tasks.length, 1);
});

test('worker routes and worker notices are not affected by the leader precheck', async () => {
  const { state, tasks, bus, leader } = fixture();
  state.orchestra.peers = 'on';
  await bus.tool({ generation: state.orchestra.generation, projectKey: 'app', convId: 'w2' }, { action: 'send', target: 'w1', text: 'deploy notes are ready' }).catch(() => {});
  await assert.rejects(bus.tool(leader({ workerNotice: true }), delegate('deploy to prod')), /notification/i);
  assert.equal(tasks.length <= 1, true);
});

// approvals: failed records always carry a non-empty reason
const odd = [undefined, null, '', 0 === 1, new Error(), new Error(' '), new Error('​'), new Error('undefined'), { message: undefined }, {}, Object.create(null), Symbol('x'), { toString() { throw new Error('boom'); } }, { message: {} }];
test('a failed approval always stores a non-empty string reason, whatever dispatch throws', async () => {
  for (const thrown of odd) {
    const { bus, leader } = fixture(() => { throw thrown; });
    const req = await bus.tool(leader(), delegate('deploy to prod', { approval: 'Deploy app prod' }));
    const { record, changed } = await bus.approvals.decide(req.id, true, 42);
    assert.equal(changed, true);
    assert.equal(record.status, 'failed');
    assert.equal(typeof record.error, 'string', String(Object.prototype.toString.call(thrown)));
    assert.ok(record.error.trim().length > 0);
    assert.ok(!/^(?:undefined|null|\[object)/.test(record.error));
    assert.ok('error' in JSON.parse(JSON.stringify(record)));
  }
});

test('a normal failure keeps its message, hides tokens, and a queued retry clears the error', async () => {
  let attempts = 0;
  const { bus, leader } = fixture(() => {
    attempts++;
    if (attempts === 1) throw Object.assign(new Error('busy'), { code: 'WORKSPACE_BUSY' });
    if (attempts === 2) throw new Error('boom token=abc123');
    return {};
  });
  const queued = await bus.tool(leader(), delegate('push main', { approval: 'Push main' }));
  const first = await bus.approvals.decide(queued.id, true, 42);
  assert.equal(first.record.status, 'queued');
  assert.equal('error' in first.record, false);
  await bus.approvals.drain();
  assert.equal(first.record.status, 'failed');
  assert.equal(first.record.error, 'boom [hidden]');
});

test('safeReason never returns an empty or placeholder string', () => {
  for (const thrown of odd) assert.ok(safeReason(thrown).length > 0);
  assert.equal(safeReason(new Error('x'.repeat(500))).length, 200);
  assert.equal(safeReason('plain'), 'plain');
});
