import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createOrchestra } from '../src/orchestra/orchestra.mjs';
import { critique, readHead } from '../src/orchestra/result-critic.mjs';

const minute = 60_000;
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
function fixture(t) {
  const parent = mkdtempSync(join(tmpdir(), 'orbit-autonomy-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const dir = join(parent, 'repo');
  mkdirSync(dir);
  git(dir, 'init', '-b', 'review');
  git(dir, 'config', 'user.email', 'test@example.invalid');
  git(dir, 'config', 'user.name', 'Test');
  writeFileSync(join(dir, 'example.txt'), 'original');
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'Initial');
  return dir;
}
function harness(dir, scheduler = {}) {
  let clock = 20 * minute;
  const state = { onboarding: { step: 'done' }, jobs: {} };
  const launches = [], cards = [], recalls = [], alerts = [];
  const make = () => createOrchestra({ state, dir: join(dir, '..'), owner: 25, now: () => clock, save() {}, agents: () => ['agy'], projects: () => ['app', 'other'],
    getProjectDir: () => dir, notifyApproval: async row => { cards.push(row); return { message_id: 1 }; }, sessions: () => [],
    notifyAutonomy: async rows => { alerts.push(rows.map(x => x.id)); return true; },
    memory: { context: () => '', tool: key => { recalls.push(key); return { items: ['Goal: more first deposits'] }; }, finish() {} },
    scheduler: { list: () => [], tick() {}, observe() {}, ...scheduler }, leaderIdle: () => !state.jobs.planner,
    async submit(dest, text, meta) {
      launches.push({ dest, text, meta });
      const task = { id: launches.length, projectKey: dest.project, agentId: 'agy', workdir: meta.heartbeat ? join(dir, '..') : dir, orchestra: meta };
      if (meta.backlogRun) Object.assign(meta, { backlogBase: await readHead(dir), backlogBranch: 'review' });
      state.jobs[meta.heartbeat ? 'planner' : task.id] = { active: task };
      return { queued: false, taskId: task.id };
    } });
  let bus = make();
  bus.configure({ chatId: 25, threadId: 0, agent: 'agy' });
  const leader = () => ({ leader: true, generation: state.orchestra.generation });
  return { get bus() { return bus; }, state, launches, cards, recalls, alerts, leader, restart() { bus = make(); }, advance(ms) { clock += ms; } };
}
const add = (h, props = {}) => h.bus.tool(h.leader(), { action: 'backlog_add', project: 'app', title: 'Improve signup', brief: 'Add a local test', depositImpact: 5, ...props });
const evidence = x => 'Work summary\nORBIT_EVIDENCE ' + JSON.stringify(x);

test('a timer turn of the orchestrator reads the backlog and proposes; it cannot accept or start anything', async t => {
  const wake = async (running, run) => run({ deliveryId: 'wake-1', reason: 'Look at the work', trigger: {} });
  const h = harness(fixture(t), { tick: wake });
  await h.bus.tick([]);
  const turn = h.launches.find(x => x.meta.deliveryId === 'wake-1').meta;
  const list = await h.bus.tool(turn, { action: 'backlog_list' });
  assert.equal(list.total, 0);
  const item = await h.bus.tool(turn, { action: 'backlog_add', project: 'app', title: 'Improve signup', brief: 'Add a local test', depositImpact: 5 });
  assert.equal(item.triage, 'proposed');
  await assert.rejects(async () => h.bus.tool(turn, { action: 'backlog_add', project: 'app', title: 'Other', brief: 'More', depositImpact: 1, triage: 'accepted' }), /only propose/);
  for (const action of ['backlog_update', 'backlog_next', 'goal', 'journal']) {
    await assert.rejects(async () => h.bus.tool(turn, { action, id: item.id, triage: 'accepted' }), /only available to the orchestrator/, action);
  }
  h.bus.autonomy.toggle(true);
  await h.bus.tick([]);
  assert.ok(!h.launches.some(x => x.meta.backlogRun), 'a proposal does not start by itself');
});

test('heartbeat waits when off, executes highest impact exactly once, recalls goals and batches verified commits', async t => {
  const dir = fixture(t), h = harness(dir);
  await add(h, { depositImpact: 1 });
  const high = await add(h);
  await h.bus.tick([]);
  assert.equal(h.launches.length, 0);
  h.bus.autonomy.toggle(true);
  await Promise.all([h.bus.tick([]), h.bus.tick([])]);
  const [worker, planner] = h.launches;
  assert.equal(worker.meta.backlogId, high.id);
  assert.equal(planner.meta.heartbeat, true);
  assert.match(h.bus.context({ agentId: 'agy', projectKey: '_root', orchestra: planner.meta }, 'Heartbeat'), /more first deposits/);
  assert.ok(h.recalls.includes('app'));
  await assert.rejects(h.bus.tool(planner.meta, { action: 'delegate', project: 'app', agent: 'agy', text: 'Start a task' }), /heartbeat planner/);
  await h.bus.tool(planner.meta, { action: 'backlog_add', project: 'other', title: 'Research', brief: 'Read local data', depositImpact: 2, dependsOn: [] });
  await assert.rejects(h.bus.tool(planner.meta, { action: 'backlog_add', project: 'other', title: 'Second', brief: 'Read local data', depositImpact: 2 }), /at most one/);
  await assert.rejects(h.bus.tool({ generation: h.leader().generation }, { action: 'backlog_list' }), /only available/);
  h.restart();
  await h.bus.tick([]);
  assert.equal(h.launches.length, 2);
  writeFileSync(join(dir, 'example.txt'), 'new');
  git(dir, 'commit', '-am', 'Improve signup');
  const commit = await readHead(dir);
  const task = h.state.jobs[1].active;
  await h.bus.finish(task, 'executor-1', evidence({ files: ['example.txt'], commit }), true);
  delete h.state.jobs[1];
  assert.equal((await h.bus.tool(h.leader(), { action: 'backlog_list' })).items[0].status, 'ready');
  h.advance(6 * minute);
  await h.bus.tick([]);
  assert.equal(h.cards.length, 1);
  assert.equal(h.cards[0].items[0].commit, commit);
  assert.equal(h.cards[0].items[0].branch, 'review');
  h.advance(6 * minute);
  await h.bus.tick([]);
  assert.equal(h.cards.length, 1);
  const before = h.launches.length;
  // The fake worker runs in the same fixture folder; production gives each new task a separate worktree.
  for (const key of Object.keys(h.state.jobs)) if (key !== 'planner') delete h.state.jobs[key];
  const { record } = await h.bus.approvals.decide(h.cards[0].id, true, 25);
  assert.equal(record.status, 'approved');
  assert.equal(h.launches.length, before);
  const row = (await h.bus.tool(h.leader(), { action: 'backlog_list' })).items[0];
  assert.equal(row.status, 'done');
  assert.equal(row.run.session, 'executor-1');
  assert.equal(await readHead(dir), commit);
});

test('loss is held instead of retried; stale commits invalidate the whole review', async t => {
  const dir = fixture(t), h = harness(dir);
  const item = await add(h);
  h.bus.autonomy.toggle(true);
  await h.bus.tick([]);
  delete h.state.jobs[1];
  h.advance(7 * minute);
  await h.bus.tick([]);
  assert.equal(h.bus.autonomy.summary().backlog[0].result, 'missing_run');
  assert.equal(h.launches.length, 2);
  await h.bus.tool(h.leader(), { action: 'backlog_update', id: item.id, status: 'todo' });
  await h.bus.tool(h.leader(), { action: 'backlog_next' });
  writeFileSync(join(dir, 'example.txt'), 'new');
  git(dir, 'commit', '-am', 'Result');
  await h.bus.finish(h.state.jobs[3].active, 'executor-1', evidence({ commit: await readHead(dir) }), true);
  delete h.state.jobs[3];
  h.advance(6 * minute);
  await h.bus.tick([]);
  writeFileSync(join(dir, 'example.txt'), 'uncommitted');
  const { record } = await h.bus.approvals.decide(h.cards[0].id, true, 25);
  assert.equal(record.status, 'failed');
  assert.equal(h.bus.autonomy.summary().backlog[0].review, 'stale');
});

test('branch changed before batching is blocked and alerts only once', async t => {
  const dir = fixture(t), h = harness(dir);
  const item = await add(h);
  h.bus.autonomy.toggle(true);
  await h.bus.tick([]);
  writeFileSync(join(dir, 'example.txt'), 'new');
  git(dir, 'commit', '-am', 'Result');
  await h.bus.finish(h.state.jobs[1].active, 'executor-1', evidence({ commit: await readHead(dir) }), true);
  delete h.state.jobs[1];
  writeFileSync(join(dir, 'example.txt'), 'uncommitted');
  h.advance(6 * minute);
  await h.bus.tick([]);
  assert.equal(h.cards.length, 0);
  assert.deepEqual(h.alerts, [[item.id]]);
  assert.equal(h.bus.autonomy.summary().backlog[0].status, 'blocked');
  h.advance(20 * minute);
  await h.bus.tick([]);
  assert.deepEqual(h.alerts, [[item.id]]);
  const { entries } = await h.bus.tool(h.leader(), { action: 'journal' });
  assert.equal(entries[0].expected, 5);
  assert.equal(entries[0].actual, undefined);
});

test('critic verifies local file, HEAD and a real delivery receipt independently', async t => {
  const dir = fixture(t), head = await readHead(dir);
  symlinkSync('/dev/null', join(dir, 'outside'));
  const good = await critique({ answer: evidence({ files: ['example.txt'], commit: head, sent: ['summary.txt'] }), cwd: dir, receipts: [{ name: 'summary.txt', messageId: 2 }] });
  assert.equal(good.status, 'verified');
  const bad = await critique({ answer: evidence({ files: ['outside', '../elsewhere'], commit: 'a'.repeat(40), sent: ['not-sent.txt'] }), cwd: dir });
  assert.equal(bad.status, 'mismatch');
  assert.equal(bad.issues.length, 3);
  const hidden = await critique({ answer: evidence({}), cwd: dir, baseline: head });
  assert.equal(hidden.status, 'mismatch'); // unreported dirty workspace
  assert.equal((await critique({ answer: 'I sent it', cwd: dir })).status, 'unverified');
});

test('a backlog item without a named agent goes to Codex first only while little of the Claude week is left', async t => {
  const dir = fixture(t), picked = [];
  for (const [claude, agent, expected] of [[0.1, undefined, 'codex'], [0.5, undefined, 'claude'], [0.1, 'claude', 'claude']]) {
    const state = { onboarding: { step: 'done' }, jobs: {} };
    const bus = createOrchestra({ state, dir: join(dir, '..'), owner: 25, now: () => 20 * minute, save() {}, agents: () => ['claude', 'codex'], projects: () => ['app'], getProjectDir: () => dir,
      notifyApproval: async () => ({ message_id: 1 }), sessions: () => [], usage: { mode: 'off', weekLeft: () => ({ claude, codex: 0.9 }) },
      memory: { context: () => '', tool: () => ({ items: [] }), finish() {} }, scheduler: { list: () => [], tick() {}, observe() {} },
      async submit(dest) { picked.push(dest.agent); return { queued: false, taskId: 1 }; } });
    bus.configure({ chatId: 25, threadId: 0, agent: 'claude' });
    const route = { leader: true, generation: state.orchestra.generation };
    bus.autonomy.toggle(true);
    const { id } = await bus.tool(route, { action: 'backlog_add', project: 'app', title: `Item ${claude} ${agent}`, brief: 'Add a local test', impact: 5, ...(agent ? { agent } : {}) });
    await bus.tool({ ...route, ownerAsked: true }, { action: 'backlog_update', id, triage: 'accepted' });
    await bus.tool(route, { action: 'backlog_next' });
    assert.equal(picked.at(-1), expected);
  }
});
