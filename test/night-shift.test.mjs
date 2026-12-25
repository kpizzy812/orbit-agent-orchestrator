import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.ORBIT_LANG = 'en';
const { createOrchestra } = await import('../src/orchestra/orchestra.mjs');
const { digestLines } = await import('../src/orchestra/autonomy-view.mjs');
const { shiftStatusLines } = await import('../src/orchestra/shift-view.mjs');

const MIN = 60_000, HOUR = 60 * MIN, START = Date.UTC(2026, 6, 1, 22, 0);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]), Buffer.alloc(40, 1)]);
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();

function harness(t, { accounts = null, projects = ['app', 'shop', 'site'], agents = ['claude'], hostSlots } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'night-shift-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.email', 'test@example.invalid');
  git(repo, 'config', 'user.name', 'Test');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'Initial');
  let clock = START;
  const h = { state: { onboarding: { step: 'done' }, jobs: {} }, launches: [], cards: [], digests: [], stopped: [], pictures: [], hold: null, cpu: 0, heard: {}, fail: null, accounts, parallelStarts: 0, idle: false,
    advance: ms => { clock += ms; }, clock: () => clock, repo };
  let entering = 0, grant = 0;
  const make = () => createOrchestra({ state: h.state, dir: root, owner: 42, now: () => clock, save() {}, agents: () => agents, projects: () => projects, sessions: () => [], getProjectDir: () => repo,
    memory: { context: () => '', tool: () => ({ items: [] }), finish() {} }, scheduler: { list: () => [], tick() {}, observe() {} }, leaderIdle: () => h.idle,
    notifyApproval: async a => { h.cards.push(a); return { message_id: h.cards.length }; }, notifyDigest: async d => { h.digests.push(d); return true; },
    notifyAutonomy: async () => { h.alerts = (h.alerts || 0) + 1; return true; }, maxHeavy: () => 1,
    providerLimited: id => Boolean(h.limited?.includes(id)), hostSlots,
    accounts: { shift: () => h.accounts?.() || null, grant: { reserve: () => 'spare', until: () => grant, set: v => { grant = v || 0; return true; } } },
    shiftHost: { hold: () => h.hold, cpu: () => h.cpu, stopRun: id => { h.stopped.push(id); for (const [k, j] of Object.entries(h.state.jobs)) if (j.active.orchestra.backlogRun === id) delete h.state.jobs[k]; },
      pictures: async x => { h.pictures.push(...x.pictures); },
      closing: id => Boolean(h.closing?.includes(id)),
      load: () => ({ working: Object.values(h.state.jobs).length, runs: Object.values(h.state.jobs).map(j => ({ runId: j.active.orchestra.backlogRun, heardAt: h.heard[j.active.id] ?? j.active.at, pid: 77 })) }) },
    async submit(dest, text, meta) {
      if (meta.leader) { (h.leaderTurns ||= []).push(meta); return { taskId: 'lead' }; }
      h.parallelStarts = Math.max(h.parallelStarts, ++entering);
      await new Promise(r => setTimeout(r, 2));
      entering--;
      if (h.fail) throw Object.assign(new Error('Updating files: 47%'), { notQueued: true });
      const n = h.launches.length + 1, branch = `task-${n}`, tree = path.join(root, `tree-${n}`);
      git(repo, 'worktree', 'add', '-b', branch, tree, 'main');
      Object.assign(meta, { backlogBase: git(tree, 'rev-parse', 'HEAD'), backlogBranch: branch });
      const task = { id: n, projectKey: dest.project, agentId: dest.agent, workdir: tree, orchestra: meta, prompt: text, at: clock };
      h.launches.push({ dest, text, meta, task });
      h.state.jobs[n] = { active: task };
      return { queued: false, taskId: n, branch };
    } });
  h.bus = make();
  h.restart = () => { h.bus = make(); };
  h.bus.configure({ chatId: 42, threadId: 0, agent: 'claude' });
  h.route = extra => ({ generation: h.state.orchestra.generation, leader: true, ownerAsked: true, ...extra });
  h.add = (title, props = {}) => (clock++, h.bus).tool(h.route(), { action: 'backlog_add', project: 'app', title, brief: `Do it locally: ${title}`, impact: 5, ...props });
  h.start = (args = {}) => h.bus.tool(h.route(), { action: 'shift', op: 'start', until: '08:00', ...args });
  h.settle = async () => { await h.bus.autonomy.shift.settled(); };
  h.tick = async () => { await h.bus.tick([]); await h.settle(); };
  h.items = () => h.state.orchestra.autonomy.items;
  // The executor reports: a commit on its branch, only text, or a failure.
  h.finish = async (n, { commit = true, ok = true, picture = false, account = 'main' } = {}) => {
    const { task } = h.launches[n - 1], evidence = {};
    if (commit) {
      fs.writeFileSync(path.join(task.workdir, `file-${n}.txt`), String(n));
      if (picture) fs.writeFileSync(path.join(task.workdir, 'screen.png'), PNG);
      git(task.workdir, 'add', '.');
      git(task.workdir, 'commit', '-m', `Task ${n}`);
      Object.assign(evidence, { files: [`file-${n}.txt`, ...(picture ? ['screen.png'] : [])], commit: git(task.workdir, 'rev-parse', 'HEAD') });
    }
    delete h.state.jobs[n];
    await h.bus.finish(task, `conv-${n}`, ok ? `Finished task ${n}\nORBIT_EVIDENCE ${JSON.stringify(evidence)}` : 'CLI error', ok, undefined, { cwd: task.workdir, account });
    await h.settle();
  };
  return h;
}
const window = (used, resetsIn, length, at = START) => ({ used, resetsAt: at + resetsIn, at, length });

test('the shift keeps the floor: a finished task is followed at once by the next accepted one, several per project', async t => {
  const h = harness(t);
  for (let i = 1; i <= 6; i++) await h.add(`Task ${i}`);
  const view = await h.start({ sessions: 3 });
  assert.equal(view.active, true);
  assert.equal(new Date(view.until).toISOString(), '2026-07-02T08:00:00.000Z');
  await h.settle();
  assert.equal(h.launches.length, 3, 'the floor is reached right after the start, without a timer');
  assert.equal(h.parallelStarts, 1, 'working copies are made one at a time');
  await h.finish(1);
  assert.equal(h.launches.length, 4, 'the next one starts from the finish itself');
  await h.finish(2, { ok: false });
  assert.equal(h.launches.length, 5);
  await h.tick();
  assert.equal(h.launches.length, 5, 'never above the floor without a reason');
  assert.ok(h.launches.every(x => x.meta.shift === view.id && x.meta.automatic && /No push, merge, deploy/.test(x.text)), 'the rules of background work are unchanged');
  assert.equal(h.cards.length, 0, 'no cards at night');
});

test('projects of the shift only, spread evenly; proposals, owner items and weight 0 never run', async t => {
  const h = harness(t);
  for (let i = 1; i <= 3; i++) await h.add(`Task app ${i}`, { impact: 100 });
  await h.add('Task shop', { project: 'shop', impact: 1 });
  await h.add('Task site', { project: 'site', impact: 999 });
  h.bus.autonomy.shift.start({ until: '08:00', floor: 2, projects: ['app', 'shop'] });
  await h.settle();
  assert.deepEqual(h.launches.map(x => x.dest.project).sort(), ['app', 'shop']);

  const quiet = harness(t);
  await quiet.add('Task one');
  quiet.items()[0].triage = 'proposed';
  await quiet.add('Task two', { project: 'shop' });
  quiet.bus.autonomy.setGoal('shop', { type: 'velocity', weight: 0 });
  await quiet.start();
  await quiet.settle();
  assert.equal(quiet.launches.length, 0);
});

test('a short server gets nothing new; the shift says why and goes on when there is room', async t => {
  const h = harness(t);
  await h.add('Task 1');
  h.hold = { reason: 'memory' };
  await h.start();
  await h.settle();
  assert.equal(h.launches.length, 0);
  assert.match(shiftStatusLines(h.bus.autonomy.shift.view(), 'UTC').join('\n'), /Nothing new is started right now: the server is short of memory/);
  h.hold = null;
  await h.tick();
  assert.equal(h.launches.length, 1);
});

test('heavy tasks of the shift share the slots of the delegated ones; light ones go past them', async t => {
  const h = harness(t);
  await h.add('Run the playwright suite', { impact: 9 });
  await h.add('Render with blender', { impact: 8 });
  await h.add('Rename a helper', { impact: 1 });
  await h.start();
  await h.settle();
  assert.deepEqual(h.launches.map(x => /Backlog objective: (.*)/.exec(x.text)[1]), ['Run the playwright suite', 'Rename a helper']);
});

test('the slot of this server is taken and a host is free: the heavy work of the shift starts; without the host it waits', async t => {
  let room = 0;
  const asked = [];
  const h = harness(t, { hostSlots: { busy: () => 0, free: (dest, meta) => { if (dest) asked.push([dest.project, meta.from]); return room; } } });
  await h.add('Run the playwright suite', { impact: 9 });
  await h.add('Render with blender', { impact: 8 });
  await h.start();
  await h.settle();
  assert.equal(h.launches.length, 1, 'one slot here, no host');
  assert.equal(h.launches[0].meta.heavy, true);
  room = 1;
  await h.tick();
  assert.equal(h.launches.length, 2);
  assert.deepEqual(asked.at(-1), ['app', 'orchestrator']);
});

test('pace: both windows are seen; the limit stops new starts, another agent takes over, a reset resumes', async t => {
  let five = window(0.95, HOUR), week = window(0.3, 72 * HOUR);
  const h = harness(t, { accounts: () => [{ id: 'main', reserve: false, usage: { fiveHour: five, week }, limitedUntil: 0, running: h.launches.filter(x => h.state.jobs[x.task.id] && x.dest.agent === 'claude').length }], agents: ['claude', 'codex'] });
  await h.add('Task 1', { agent: 'claude' });
  await h.add('Task 2');
  await h.start({ sessions: 2 });
  await h.settle();
  assert.deepEqual(h.launches.map(x => x.dest.agent), ['codex']);
  assert.match(shiftStatusLines(h.bus.autonomy.shift.view(), 'UTC').join('\n'), /at their limit, until 23:00/);
  h.advance(HOUR + MIN);
  h.heard[1] = h.clock();
  five = window(0.02, 5 * HOUR, 0, h.clock());
  week = window(0.3, 71 * HOUR, 0, h.clock());
  await h.tick();
  assert.deepEqual(h.launches.map(x => [x.dest.agent, x.meta.paceAccount]), [['codex', undefined], ['claude', 'main']]);
});

test('the reserve seat is only a mark for the bot, which checks the permission itself', async t => {
  const h = harness(t, { accounts: () => [{ id: 'main', reserve: false, usage: null, limitedUntil: h.clock() + HOUR, running: 0 }, { id: 'spare', reserve: true, usage: null, limitedUntil: 0, running: 0 }] });
  h.limited = ['claude'];
  await h.add('Task 1');
  await h.start({ sessions: 1 });
  await h.settle();
  assert.equal(h.launches[0].meta.preferReserve, true);
  assert.equal(h.launches[0].meta.paceAccount, undefined);
});

test('a silent session is restarted once, then it goes to the summary; CPU of a quiet build is a sign of life', async t => {
  const h = harness(t);
  await h.add('Task 1');
  await h.start({ sessions: 1 });
  await h.settle();
  const run = (minutes, busy) => async () => { for (let i = 0; i < minutes; i++) { h.advance(MIN); if (busy) h.cpu += 60 * 100; await h.tick(); } };
  await run(90, true)();
  assert.equal(h.launches.length, 1, 'silent but busy: left alone');
  await run(45, false)();
  assert.equal(h.stopped.length, 1);
  assert.equal(h.launches.length, 2, 'one fresh start');
  assert.match(h.launches[1].text, /went silent and was stopped\. Its unfinished work may be in the local branch task-1/);
  // The late report of the stopped process changes nothing.
  await h.bus.finish(h.launches[0].task, 'conv-1', 'Stopped', false, 'stopped', { cwd: h.launches[0].task.workdir });
  assert.equal(h.items()[0].status, 'running');
  await run(45, false)();
  assert.equal(h.launches.length, 2);
  assert.deepEqual([h.items()[0].status, h.items()[0].result.status], ['blocked', 'stuck']);
});

test('a lost session (no process after a restart) is started again once', async t => {
  const h = harness(t);
  await h.add('Task 1');
  await h.start({ sessions: 1 });
  await h.settle();
  h.state.jobs = {};
  h.restart();
  h.advance(6 * MIN);
  await h.tick(); await h.tick();
  assert.equal(h.launches.length, 2);
});

test('a working copy that could not be made returns the task to the queue, twice, then it is reported', async t => {
  const h = harness(t);
  await h.add('Task 1');
  h.fail = true;
  await h.start();
  await h.settle();
  assert.equal(h.items()[0].status, 'todo');
  await h.tick();
  assert.equal(h.items()[0].startFails, 1, 'a pause before the next try');
  for (let i = 0; i < 3; i++) { h.advance(3 * MIN); await h.tick(); }
  assert.deepEqual([h.items()[0].status, h.items()[0].result.status], ['blocked', 'start_failed']);
});

test('the end: nothing new in the last part, then one message with projects, branches, buttons, pictures and limits', async t => {
  let used = 0.2;
  const h = harness(t, { accounts: () => [{ id: 'main', reserve: false, usage: { at: h.clock(), fiveHour: window(used, 4 * HOUR, 0, h.clock()), week: window(used / 2, 90 * HOUR, 0, h.clock()) }, limitedUntil: 0, running: Object.keys(h.state.jobs).length }] });
  for (let i = 1; i <= 4; i++) await h.add(`Task ${i}`, { project: i % 2 ? 'app' : 'shop' });
  await h.start({ sessions: 3 });
  await h.settle();
  await h.finish(1, { picture: true });
  await h.finish(2, { commit: false });
  await h.finish(3, { ok: false });
  await h.add('Task late');
  used = 0.6;
  h.advance(10 * HOUR - 20 * MIN);
  h.heard[4] = h.clock();
  await h.tick();
  assert.equal(h.launches.length, 4, 'the last half hour is for finishing');
  assert.equal(h.cards.length + h.digests.length, 0);
  h.advance(21 * MIN);
  h.heard[4] = h.clock();
  await h.tick();
  assert.equal(h.cards.length, 1);
  const text = digestLines(h.cards[0].digest).join('\n');
  assert.match(text, /Night shift 22:00–08:00/);
  assert.match(text, /Done: 1 · branches ready: 1 · not finished: 1 · still running: 1/);
  assert.match(text, /📁 <b>app<\/b>[\s\S]*<b>1\.<\/b> Task 1 · <code>task-1<\/code>/);
  assert.match(text, /main: week 10% → 30%, 5 hours 20% → 60%, runs 3/);
  assert.match(text, /Accepted work still waiting: 1/);
  assert.match(text, /nothing is merged, pushed or deployed/);
  assert.deepEqual(h.pictures.map(p => p.project), ['app']);
  assert.equal(h.cards[0].items[0].branch, 'task-1');
  h.restart();
  for (let i = 0; i < 5; i++) { h.advance(3 * MIN); h.heard[4] = h.clock(); await h.tick(); }
  assert.equal(h.cards.length + h.digests.length, 1, 'one summary, also after a restart');
  // The straggler still gets its own card once the first one is decided.
  await h.finish(4);
  await h.bus.approvals.decide(h.cards[0].id, true, 42, 'test');
  h.advance(10 * MIN);
  await h.tick();
  assert.equal(h.cards.length, 2);
  assert.equal(h.cards[1].items[0].branch, 'task-4');
  assert.equal(h.launches.length, 4, 'after the shift nothing starts by itself');
});

test('an empty shift still reports, and a summary that Telegram refused is tried again', async t => {
  const h = harness(t);
  await h.start();
  let refuse = 1;
  const push = h.digests.push.bind(h.digests);
  h.digests.push = d => { if (refuse-- > 0) throw new Error('offline'); return push(d); };
  h.advance(10 * HOUR + MIN);
  await h.tick();
  assert.equal(h.digests.length, 0);
  h.advance(3 * MIN);
  await h.tick();
  assert.equal(h.digests.length, 1);
  assert.match(digestLines(h.digests[0]).join('\n'), /No task was started/);
});

test('when accepted work runs short the planner is asked more often, for projects of the shift only', async t => {
  const h = harness(t);
  h.idle = true;
  await h.start({ projects: ['shop'] });
  await h.tick();
  assert.deepEqual(h.leaderTurns.map(m => m.planProjects), [['shop']]);
  h.advance(31 * MIN);
  await h.tick();
  assert.equal(h.leaderTurns.length, 2);
});

test('a very full night fits one Telegram message and the stored record', async () => {
  const { shiftReport, shiftLines } = await import('../src/orchestra/shift-view.mjs');
  const items = Array.from({ length: 60 }, (_, i) => ({ id: String(i), project: `project-${i % 9}`, title: `A long title of the task number ${i} `.repeat(4), status: ['done', 'ready', 'blocked'][i % 3], result: { answer: 'Long answer '.repeat(30), branch: `orbit/branch-with-a-long-name-${i}`, status: 'failed' } }));
  const data = shiftReport({ record: { startedAt: START, until: START + 10 * HOUR, starts: 60, usage: {}, runs: { main: 60 } }, items, now: START + 10 * HOUR, tz: 'UTC' });
  assert.equal(data.counts.done, 20);
  assert.ok(JSON.stringify({ key: 'shift:x', shift: data }).length < 8000);
  assert.ok(shiftLines(data, 2500).join('\n').length <= 2600);
});

// ---- Found by the independent review of the shift ----
test('work the owner stopped, or took over with a message of his own, is not started again as a lost session', async t => {
  for (const reason of ['stopped', 'replaced', 'unqueued']) {
    const h = harness(t);
    await h.add('Task 1');
    await h.start({ sessions: 1 });
    await h.settle();
    const { task } = h.launches[0];
    delete h.state.jobs[1];
    await h.bus.dropped(task, reason);
    h.advance(6 * MIN);
    await h.tick(); await h.tick();
    assert.equal(h.launches.length, 1, reason);
    assert.deepEqual([h.items()[0].status, h.items()[0].result.status], ['blocked', 'stopped'], reason);
  }
});

test('a stopped process that is still closing is not a lost session', async t => {
  const h = harness(t);
  await h.add('Task 1');
  await h.start({ sessions: 1 });
  await h.settle();
  const { task } = h.launches[0];
  h.advance(20 * MIN);
  // stopJob forgets the job at once, the process and its report need seconds more.
  delete h.state.jobs[1];
  h.closing = [task.orchestra.backlogRun];
  await h.tick();
  assert.equal(h.launches.length, 1);
  h.closing = [];
  await h.bus.finish(task, 'conv-1', 'Stopped', false, 'stopped', { cwd: task.workdir });
  await h.settle();
  assert.equal(h.launches.length, 1);
  assert.equal(h.items()[0].status, 'blocked');
});

test('when everything fails in a row the shift pauses instead of burning the whole backlog', async t => {
  const h = harness(t);
  for (let i = 1; i <= 12; i++) await h.add(`Task ${i}`);
  await h.start({ sessions: 1 });
  await h.settle();
  for (let i = 1; i <= 12 && h.launches.length === i; i++) await h.finish(i, { ok: false, commit: false });
  assert.equal(h.launches.length, 3, 'three failures in a row');
  assert.match(shiftStatusLines(h.bus.autonomy.shift.view(), 'UTC').join('\n'), /several tasks in a row failed, until 22:30/);
  h.advance(29 * MIN);
  await h.tick();
  assert.equal(h.launches.length, 3);
  h.advance(2 * MIN);
  await h.tick();
  assert.equal(h.launches.length, 4, 'one try after the pause');
  await h.finish(4, { ok: false, commit: false });
  assert.equal(h.launches.length, 4, 'it failed too: a longer pause at once');
  h.advance(59 * MIN);
  await h.tick();
  assert.equal(h.launches.length, 4);
  h.advance(2 * MIN);
  await h.tick();
  assert.equal(h.launches.length, 5);
  await h.finish(5);
  assert.equal(h.launches.length, 6, 'a result ends the series');
});

test('an old screen does not open the reserve or start a shift for the next day', async t => {
  const { createShiftPage } = await import('../src/orchestra/shift-page.mjs');
  const h = harness(t);
  const page = createShiftPage({ shift: h.bus.autonomy.shift, projects: () => ['app'], payload: (text, rows) => ({ text, rows }) });
  const button = (text, action, value) => ({ text, action, value });
  const find = (view, label) => view.rows.flat().find(b => label.test(b.text));
  const screen = page.page(button, { until: '23:00', floor: 3, projects: null });
  h.advance(90 * MIN); // 23:30: the time on the buttons is over
  for (const label of [/Use both accounts until 23:00/, /Start the shift/]) {
    const b = find(screen, label);
    const view = page.press(button, b.action, b.value);
    assert.match(view.text, /⚠️/);
  }
  assert.equal(h.bus.autonomy.shift.view().reserve.until, null);
  assert.equal(h.bus.autonomy.shift.active(), false);
  // A fresh screen works.
  const next = page.page(button, { until: '08:00', floor: 2, projects: null });
  for (const label of [/Start the shift/, /Use both accounts until 08:00/]) page.press(button, find(next, label).action, find(next, label).value);
  assert.equal(new Date(h.bus.autonomy.shift.view().until).toISOString(), '2026-07-02T08:00:00.000Z');
  assert.equal(new Date(h.bus.autonomy.shift.view().reserve.until).toISOString(), '2026-07-02T08:00:00.000Z');
});

test('a project that became private during the shift leaves the starts, the status for the leader and the summary', async t => {
  const projects = ['app', 'shop'];
  const h = harness(t, { projects });
  await h.add('Task app');
  await h.add('Secret plan one', { project: 'shop' });
  await h.add('Secret plan two', { project: 'shop' });
  await h.start({ sessions: 2, projects: ['app', 'shop'] });
  await h.settle();
  assert.deepEqual(h.launches.map(x => x.dest.project).sort(), ['app', 'shop']);
  const shop = h.launches.findIndex(x => x.dest.project === 'shop') + 1;
  await h.finish(shop, { picture: true });
  h.state.orchestra.shift.other = [{ project: 'shop', title: 'Secret side task', ok: true }];
  const started = h.launches.length;
  projects.splice(1, 1); // private from now on
  await h.finish(h.launches.findIndex(x => x.dest.project === 'app') + 1);
  assert.ok(h.launches.slice(started).every(x => x.dest.project === 'app'), 'nothing more starts there');
  const status = await h.bus.tool(h.route(), { action: 'shift', op: 'status' });
  assert.deepEqual(status.projects, ['app']);
  h.advance(11 * HOUR);
  h.state.jobs = {};
  for (let i = 0; i < 3; i++) await h.tick();
  assert.ok(h.cards.length + h.digests.length, 'the summary was sent');
  assert.doesNotMatch(JSON.stringify([h.cards, h.digests]), /shop|Secret/);
  assert.equal(h.pictures.length, 0);
});
