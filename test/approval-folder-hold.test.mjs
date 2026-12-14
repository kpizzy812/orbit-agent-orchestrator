import test from 'node:test';
import assert from 'node:assert/strict';
import { createOrchestra } from '../src/orchestra/orchestra.mjs';

function fixture(t, now = { v: 1_700_000_000_000 }) {
  const state = { onboarding: { step: 'done' } };
  const tasks = [], saves = [];
  const sessions = [
    { id: 'w-app', project: 'app', agent: 'agy' },
    { id: 'w-root', project: 'app', agent: 'agy', workdir: '/projects/app' },
    { id: 'w-app-wt', project: 'app', agent: 'agy', workdir: '/wt/app-feature' },
    { id: 'w-lib', project: 'lib', agent: 'agy' },
    { id: 'w-ghost', project: 'ghost', agent: 'agy' },
  ];
  const bus = createOrchestra({ state, owner: 42, save: () => saves.push(1), now: () => now.v, agents: () => ['agy'],
    projects: () => ['app', 'lib'], getProjectDir: project => `/projects/${project}`, sessions: () => sessions, memory: { context: () => '' }, scheduler: { list: () => [], cancel() {}, observe() {} },
    notifyApproval: async () => ({ message_id: 9 }),
    submit: (dest, prompt, meta) => tasks.push({ prompt, dest, orchestra: meta }) });
  bus.configure({ chatId: -100, threadId: 7, agent: 'agy' });
  const gen = () => state.orchestra.generation;
  const nightly = () => ({ generation: gen(), leader: true, automatic: true, deliveryId: 'tick-1' });
  const manual = () => ({ generation: gen(), leader: true });
  return { state, tasks, bus, now, nightly, manual, saves };
}
const requestApproval = (f, args = {}) => f.bus.tool(f.manual(), { action: 'delegate', project: 'app', agent: 'agy', text: 'push release', approval: 'Push release', ...args });
const night = (f, args = {}) => f.bus.tool(f.nightly(), { action: 'delegate', project: 'app', agent: 'agy', text: 'night review', ...args });

test('pending approval for a folder blocks new automatic work there, structured by project/workdir', async t => {
  const f = fixture(t);
  const req = await requestApproval(f);
  assert.equal(req.status, 'pending');
  await assert.rejects(night(f), /waiting for the owner's approval/);
  await assert.rejects(f.bus.tool(f.nightly(), { action: 'send', target: 'w-app', text: 'ping' }), /waiting for the owner's approval/);
  assert.equal(f.tasks.length, 0);
  assert.equal(f.state.orchestra.spend.length, 0); // refused before consuming the hourly budget
});

test('independent projects, other worktrees and the leader keep working', async t => {
  const f = fixture(t);
  await requestApproval(f);
  await night(f, { project: 'lib' });
  await f.bus.tool(f.nightly(), { action: 'send', target: 'w-lib', text: 'ping' });
  await f.bus.tool(f.nightly(), { action: 'send', target: 'w-app-wt', text: 'ping' }); // separate worktree folder
  assert.equal(f.tasks.length, 3);
  await f.bus.dispatch(f.bus.leader(), 'wake-up', { automatic: true, deliveryId: 'd' }); // timers/leader turns not blocked
  assert.equal(f.tasks.length, 4);
});

test('manual and owner-directed work is preserved', async t => {
  const f = fixture(t);
  await requestApproval(f);
  await f.bus.tool(f.manual(), { action: 'delegate', project: 'app', agent: 'agy', text: 'manual owner task' });
  await f.bus.tool(f.manual(), { action: 'send', target: 'w-app', text: 'manual message' });
  assert.equal(f.tasks.length, 2);
  assert.equal(f.tasks[0].orchestra.ownerDirected, true);
});

test('approving runs the confirmed request itself, then the folder is free again', async t => {
  const f = fixture(t);
  const req = await requestApproval(f);
  await assert.rejects(night(f), /waiting for the owner's approval/);
  const other = await requestApproval(f, { text: 'second', approval: 'Second' }); // two holds on one folder
  await f.bus.approvals.decide(req.id, true, 42);
  assert.equal(f.tasks.length, 1);
  assert.equal(f.tasks[0].prompt, 'push release');
  assert.ok(f.tasks[0].orchestra.ownerApproval);
  await assert.rejects(night(f), /waiting for the owner's approval/); // the second request still holds it
  await f.bus.approvals.decide(other.id, true, 42);
  await night(f);
  assert.equal(f.tasks.length, 3);
});

test('reject, cancel (generation change) and expiry release the folder', async t => {
  const rejected = fixture(t);
  const r = await requestApproval(rejected);
  await rejected.bus.approvals.decide(r.id, false, 42);
  await night(rejected);
  assert.equal(rejected.tasks.length, 1);

  const expired = fixture(t);
  await requestApproval(expired);
  await assert.rejects(night(expired), /waiting for the owner's approval/);
  expired.now.v += 24 * 3600 * 1000 + 1;
  await night(expired);
  assert.equal(expired.tasks.length, 1);

  const cancelled = fixture(t);
  await requestApproval(cancelled);
  cancelled.bus.disable();
  cancelled.bus.configure({ chatId: -100, threadId: 7, agent: 'agy' });
  await night(cancelled);
  assert.equal(cancelled.tasks.length, 1);
});

test('unresolved folder data never blocks a whole project', async t => {
  const f = fixture(t);
  // approval for a session whose project is unknown to the project list and has no workdir
  const ghost = await f.bus.tool(f.manual(), { action: 'send', target: 'w-ghost', text: 'x', approval: 'Ghost op' });
  assert.equal(ghost.status, 'pending');
  await night(f);
  await night(f, { project: 'lib' });
  assert.equal(f.tasks.length, 2);
  assert.equal(f.bus.approvals.holder({ project: 'ghost' }), null);
  assert.equal(f.bus.approvals.holder({}), null);
});

test('state restored after restart still holds the folder; posts never hold folders', async t => {
  const f = fixture(t);
  await requestApproval(f);
  const reloaded = JSON.parse(JSON.stringify(f.state));
  const bus2 = createOrchestra({ state: reloaded, owner: 42, save() {}, now: () => f.now.v, agents: () => ['agy'],
    projects: () => ['app', 'lib'], sessions: () => [], memory: { context: () => '' }, notifyApproval: async () => ({ message_id: 1 }),
    submit: () => {} });
  assert.ok(bus2.approvals.holder({ project: 'app' }));
  reloaded.orchestra.approvals[0].kind = 'post';
  assert.equal(bus2.approvals.holder({ project: 'app' }), null);
});

test('pending explicit root session blocks an automatic project delegate', async t => {
  const f = fixture(t);
  const req = await f.bus.tool(f.manual(), { action: 'send', target: 'w-root', text: 'push', approval: 'Push' });
  assert.equal(req.status, 'pending');
  await assert.rejects(night(f), /waiting for the owner's approval/);
  assert.equal(f.tasks.length, 0);
});

test('pending project delegate blocks an automatic send to the explicit root session', async t => {
  const f = fixture(t);
  await requestApproval(f);
  await assert.rejects(f.bus.tool(f.nightly(), { action: 'send', target: 'w-root', text: 'ping' }), /waiting for the owner's approval/);
  assert.equal(f.tasks.length, 0);
});
