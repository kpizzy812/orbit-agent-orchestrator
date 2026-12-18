import test from 'node:test';
import assert from 'node:assert/strict';
import { createOrchestra } from '../src/orchestra/orchestra.mjs';
import { createPrivacy, LEADER_SCOPE, PRIVATE_LEADER_SCOPE } from '../src/private/privacy.mjs';

// A real orchestrator core with fake transport, sessions and memory: only routing and isolation are under test.
function setup({ leader = 'claude', zvault = true } = {}) {
  const state = { currentProject: 'control', onboarding: { step: 'done' } };
  const privacy = createPrivacy({ state });
  if (zvault) privacy.setPrivate('zvault', true);
  const submitted = [], memoryCalls = [], dispatched = [];
  const sessionList = [
    { id: 'pub-1', project: 'pub', agent: 'claude' },
    { id: 'sec-1', project: 'zvault', agent: 'vast' },
    { id: 'sec-2', project: 'zvault', agent: 'claude' },
  ];
  const memory = {
    finish: (entry) => memoryCalls.push(['finish', entry.project]),
    tool: (project, args) => { memoryCalls.push(['tool', project, args.action]); return { ok: true, items: [`note of ${project}`] }; },
    context: ({ project }) => { memoryCalls.push(['context', project]); return `memory of ${project}`; },
  };
  const bus = createOrchestra({
    state, save() {}, privacy, memory,
    projects: () => ['pub', 'zvault'],
    agents: () => ['claude', 'agy', 'vast'],
    sessions: () => sessionList,
    submit: (dest, text, meta) => { submitted.push({ dest, text, meta }); return { queued: true }; },
    scheduler: { observe() {}, list: () => [] },
  });
  bus.configure({ chatId: 1, threadId: 0, agent: leader });
  const s = state.orchestra;
  const route = (extra = {}) => ({ leader: true, generation: s.generation, ...extra });
  const call = (args, extra) => bus.tool(route(extra), args);
  return { state, privacy, bus, s, submitted, memoryCalls, dispatched, call, route };
}

const fails = (promise, pattern) => assert.rejects(promise, pattern);

test('a cloud orchestrator does not see a private project or its sessions at all', async () => {
  const { call } = setup();
  const listing = await call({ action: 'sessions' });
  assert.deepEqual(listing.projects, ['pub']);
  assert.deepEqual(listing.sessions.map(x => x.id), ['pub-1']);
  assert.doesNotMatch(JSON.stringify(listing), /zvault/);
  await fails(call({ action: 'status', target: 'sec-1' }), /unavailable/);
});

test('a cloud orchestrator cannot delegate or send into a private project, even to the private agent', async () => {
  const { call, submitted } = setup();
  await fails(call({ action: 'delegate', project: 'zvault', agent: 'vast', text: 'work' }), /private/);
  await fails(call({ action: 'send', target: 'sec-1', text: 'hello' }), /unavailable/);
  await fails(call({ action: 'send', target: 'sec-2', text: 'hello' }), /unavailable/);
  assert.equal(submitted.length, 0);
  const ok = await call({ action: 'delegate', project: 'pub', agent: 'agy', text: 'work' });
  assert.equal(ok.queued, true);
  assert.match(ok.watch.id, /^[0-9a-f]{8}$/);
  assert.equal(submitted.length, 1);
});

test('once the owner allows cloud access, the cloud orchestrator works with the project again', async () => {
  const { call, privacy, submitted } = setup();
  privacy.setCloudAccess('zvault', true);
  assert.deepEqual((await call({ action: 'sessions' })).projects, ['pub', 'zvault']);
  await call({ action: 'delegate', project: 'zvault', agent: 'agy', text: 'work' });
  assert.equal(submitted.length, 1);
});

test('a private orchestrator reaches private projects only through private agents', async () => {
  const { call, submitted } = setup({ leader: 'vast' });
  const listing = await call({ action: 'sessions' });
  assert.deepEqual(listing.projects, ['pub', 'zvault']);
  assert.equal(listing.sessions.length, 3);
  await call({ action: 'delegate', project: 'zvault', agent: 'vast', text: 'work' });
  await call({ action: 'send', target: 'sec-1', text: 'more' });
  assert.equal(submitted.length, 2);
  await fails(call({ action: 'delegate', project: 'zvault', agent: 'claude', text: 'work' }), /only the Vast agent/);
  await fails(call({ action: 'send', target: 'sec-2', text: 'more' }), /only the Vast agent/);
  assert.equal(submitted.length, 2);
});

test('a private orchestrator calls cloud agents only when the owner allowed it, and never into a sealed project', async () => {
  const { call, privacy, submitted } = setup({ leader: 'vast' });
  await fails(call({ action: 'delegate', project: 'pub', agent: 'claude', text: 'work' }), /owner allows/);
  await fails(call({ action: 'send', target: 'pub-1', text: 'work' }), /owner allows/);
  assert.equal(submitted.length, 0);
  privacy.setCloudWorkers(true);
  await call({ action: 'delegate', project: 'pub', agent: 'claude', text: 'work' });
  await call({ action: 'send', target: 'pub-1', text: 'work' });
  assert.equal(submitted.length, 2);
  await fails(call({ action: 'delegate', project: 'zvault', agent: 'claude', text: 'work' }), /only the Vast agent/);
  assert.equal(submitted.length, 2);
});

test('the dispatch chokepoint refuses a cloud agent in a sealed project whatever the caller', async () => {
  const { bus, privacy } = setup({ leader: 'vast' });
  assert.throws(() => bus.dispatch({ project: 'zvault', agent: 'claude', id: null }, 'x'), /private/);
  privacy.setCloudAccess('zvault', true);
  assert.deepEqual(await bus.dispatch({ project: 'zvault', agent: 'claude', id: null }, 'x'), { queued: true });
});

test('a worker of a private project cannot notify a cloud orchestrator, but can notify a private one', async () => {
  const worker = { generation: undefined, projectKey: 'zvault', agentId: 'vast', convId: 'sec-1' };
  const cloud = setup();
  await fails(cloud.bus.tool({ ...worker, generation: cloud.s.generation }, { action: 'send', target: 'orchestrator', text: 'fact' }), /cannot notify/);
  const own = setup({ leader: 'vast' });
  assert.ok(await own.bus.tool({ ...worker, generation: own.s.generation }, { action: 'send', target: 'orchestrator', text: 'fact' }));
  const open = setup();
  assert.ok(await open.bus.tool({ ...worker, projectKey: 'pub', agentId: 'claude', generation: open.s.generation }, { action: 'send', target: 'orchestrator', text: 'fact' }));
});

test('a cloud worker never sees sessions of a private project through peers', async () => {
  const { bus, s, state } = setup();
  s.peers = 'all';
  const route = { generation: s.generation, projectKey: 'pub', agentId: 'claude', convId: 'pub-1' };
  const listing = await bus.tool(route, { action: 'sessions' });
  assert.deepEqual(listing.sessions.map(x => x.id), ['pub-1'], 'only its own project is visible');
  assert.equal(state.orchestra.peers, 'all');
  await fails(bus.tool(route, { action: 'send', target: 'sec-1', text: 'leak' }), /unavailable/);
});

test('results of a private project do not become events or replies for a cloud orchestrator', async () => {
  const cloud = setup();
  const task = { id: 7, projectKey: 'zvault', agentId: 'vast', prompt: 'p', displayTitle: 'p', orchestra: { generation: cloud.s.generation, target: 'sec-1', replyTo: 'orchestrator' } };
  await cloud.bus.finish(task, 'sec-1', 'private result text', true);
  assert.equal(cloud.s.events.length, 0);
  assert.equal(cloud.submitted.length, 0, 'the result was not returned to the cloud leader');
  assert.ok(cloud.memoryCalls.some(([kind, project]) => kind === 'finish' && project === 'zvault'), 'the run still teaches its own project scope');

  const own = setup({ leader: 'vast' });
  const same = { ...task, orchestra: { ...task.orchestra, generation: own.s.generation } };
  await own.bus.finish(same, 'sec-1', 'private result text', true);
  assert.equal(own.s.events.length, 1);
  assert.equal(own.s.events[0].priv, true);
});

test('leaving the private orchestrator drops its events before the cloud leader can read them', async () => {
  const { bus, s, state } = setup({ leader: 'vast' });
  s.events.push({ seq: 1, target: 'orchestrator', text: 'private thought', priv: true }, { seq: 2, target: 'orchestrator', text: 'public note' });
  bus.configure({ chatId: 1, threadId: 0, agent: 'claude' });
  assert.deepEqual(state.orchestra.events.map(e => e.text), ['public note']);
});

test('memory scope: a private orchestrator uses its own scope for recall, tools and completion', async () => {
  for (const [leader, scope] of [['claude', LEADER_SCOPE], ['vast', PRIVATE_LEADER_SCOPE]]) {
    const { bus, s, memoryCalls, call } = setup({ leader });
    await call({ action: 'recall', text: 'anything' });
    assert.ok(memoryCalls.some(([kind, project]) => kind === 'tool' && project === scope), leader);
    const task = { id: 1, projectKey: '_root', agentId: leader, prompt: 'p', displayTitle: 'p', orchestra: { generation: s.generation, leader: true, target: 'orchestrator' } };
    await bus.finish(task, 'conv', 'done', true);
    assert.ok(memoryCalls.some(([kind, project]) => kind === 'finish' && project === scope), leader);
    assert.ok(!memoryCalls.some(([kind, project]) => ['finish', 'tool'].includes(kind) && project !== scope && project !== undefined), leader);
  }
});

test('recall and suggest from a cloud agent never read a sealed project memory', async () => {
  const { bus, s, memoryCalls } = setup();
  const route = { generation: s.generation, projectKey: 'zvault', agentId: 'claude', convId: 'sec-2' };
  assert.deepEqual(await bus.tool(route, { action: 'recall', text: 'x' }), { ok: true, items: [] });
  assert.equal(memoryCalls.length, 0);
  const ok = await bus.tool({ ...route, agentId: 'vast' }, { action: 'recall', text: 'x' });
  assert.deepEqual(ok.items, ['note of zvault']);
});

test('the leader context of a cloud orchestrator carries no memory or roster of a private project', () => {
  const { bus, s, memoryCalls } = setup();
  const task = { projectKey: '_root', agentId: 'claude', orchestra: { leader: true, generation: s.generation } };
  const text = bus.context(task, 'please look at zvault and pub', 'fallback');
  assert.doesNotMatch(text, /zvault/);
  assert.ok(!memoryCalls.some(([, project]) => project === 'zvault'));
  assert.match(text, /pub/);
  const own = setup({ leader: 'vast' });
  const privateText = own.bus.context({ projectKey: '_root', agentId: 'vast', orchestra: { leader: true, generation: own.s.generation } }, 'please look at zvault and pub', 'fallback');
  assert.match(privateText, /zvault/);
  assert.ok(own.memoryCalls.some(([kind, project]) => kind === 'context' && project === PRIVATE_LEADER_SCOPE));
});

test('voice goes through cloud speech services, so it is off while the orchestrator is private', async () => {
  const { bus } = setup({ leader: 'vast' });
  assert.throws(() => bus.voiceContext('hi', null, []), /Voice is off/);
  await fails(bus.talk({ targets: ['orchestrator'], text: 'hello' }), /Voice is off/);
  const cloud = setup();
  assert.ok(cloud.bus.voiceContext('hi', null, []));
});

test('without privacy wiring the orchestrator behaves as before', async () => {
  const state = { onboarding: { step: 'done' } };
  const submitted = [];
  const bus = createOrchestra({ state, save() {}, projects: () => ['a'], agents: () => ['agy'],
    sessions: () => [{ id: 'a', project: 'a', agent: 'agy' }], submit: (d, text, meta) => { submitted.push(text); return {}; },
    scheduler: { observe() {}, list: () => [] }, memory: { finish() {}, tool: () => ({ ok: true, items: [] }), context: () => '' } });
  bus.configure({ chatId: 1, threadId: 0, agent: 'agy' });
  await bus.tool({ leader: true, generation: state.orchestra.generation }, { action: 'delegate', project: 'a', agent: 'agy', text: 'go' });
  assert.deepEqual(submitted, ['go']);
});
