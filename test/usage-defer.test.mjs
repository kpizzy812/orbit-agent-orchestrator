process.env.ORBIT_LANG = 'en';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createOrchestra } from '../src/orchestra/orchestra.mjs';
import { createScheduler } from '../src/orchestra/orchestra-scheduler.mjs';
import { WAKE_SLACK_MS, deferStore, waitingDeferred, wakeIdOf } from '../src/orchestra/usage-defer.mjs';
import { contextLine, usageSnapshot, usageText } from '../src/bot/usage-report.mjs';
import { createUsageService } from '../src/bot/usage-plan.mjs';

const MIN = 60_000, H = 60 * MIN;

// An orchestrator over a real on-disk scheduler; the forecast hooks are scripted.
function world(dir, state, over = {}) {
  const started = [];
  const resetAt = over.resetAt ?? Date.now() + 2 * H;
  const script = { decisions: null, hold: 0, ...over.script };
  const f = { known: true, verdict: 'no', binding: 'five_hour', type: 'feature', family: null, draft: false,
    windows: { five_hour: { p50: 0.3, p80: 0.4, left: 0.1 } }, wins: { five_hour: { resetsAt: resetAt } } };
  const usage = {
    mode: 'enforce', forecast: () => ({ f }), describe: () => 'Task ~30% of the 5-hour window.', classify: () => 'feature', line: () => '',
    plan: (tasks) => (script.decisions ? { decisions: tasks.map(t => script.decisions(t)) } : { decisions: tasks.map(t => ({ id: t.id, decision: 'run' })) }),
    hold: () => script.hold, waveCfg: over.waveCfg,
  };
  const scheduler = createScheduler(dir);
  const bus = createOrchestra({ state, owner: 42, save() {}, agents: () => ['claude'], projects: () => ['app'], sessions: () => [], memory: { context: () => '' }, scheduler,
    notifyApproval: async () => ({ message_id: 1 }), submit: (dest, prompt, meta) => { started.push({ dest, prompt, meta }); return { queued: true }; }, usage });
  if (!state.orchestra?.enabled) bus.configure({ chatId: 42, threadId: 0, agent: 'claude' });
  const route = { generation: state.orchestra.generation, leader: true, automatic: true, workId: 'lead' };
  const delegate = (extra = {}) => bus.tool(route, { action: 'delegate', project: 'app', agent: 'claude', text: 'implement export to CSV', model: undefined, ...extra });
  return { bus, scheduler, started, script, delegate, resetAt };
}
const freshState = () => ({ onboarding: { step: 'done' } });
const mkdir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'defer-'));
// make the stored timer and the stored task due now (the scheduler reads the real clock)
function makeDue(dir, state) {
  const file = path.join(fs.realpathSync(dir), 'orchestra-scheduler.json');
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const r of data.records) r.nextAt = 0;
  fs.writeFileSync(file, JSON.stringify(data));
  for (const e of Object.values(deferStore(state.orchestra).entries)) e.wakeAt = Date.now() - 1;
}

test('a task that does not fit becomes a stored task with a real timer at the reset plus the margin', async () => {
  const dir = mkdir();
  try {
    const state = freshState();
    const w = world(dir, state);
    const res = await w.delegate({ reply: true });
    assert.equal(res.deferred, true);
    assert.equal(w.started.length, 0);
    assert.equal(res.wakeAt, w.resetAt + WAKE_SLACK_MS);
    const [entry] = waitingDeferred(state.orchestra);
    assert.equal(entry.id, res.id);
    assert.equal(entry.dest.project, 'app');
    assert.equal(entry.text, 'implement export to CSV');
    assert.equal(entry.meta.replyTo, 'orchestrator', 'the delivery route is kept');
    assert.equal(entry.meta.parentWork, 'lead');
    const timers = w.scheduler.list();
    assert.equal(timers.length, 1);
    assert.equal(wakeIdOf(timers[0].reason), entry.id);
    assert.equal(timers[0].id, entry.schedId);
    assert.ok(Math.abs(timers[0].nextAt - entry.wakeAt) < MIN, 'the timer is set for the wake time');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('before the reset nothing starts; after it the stored task starts with its original context', async () => {
  const dir = mkdir();
  try {
    const state = freshState();
    const w = world(dir, state);
    const { id } = await w.delegate({ reply: true });
    await w.bus.tick([]);
    assert.equal(w.started.length, 0, 'the timer is not due');
    makeDue(dir, state);
    await w.bus.tick([]);
    assert.equal(w.started.length, 1);
    const run = w.started[0];
    assert.equal(run.dest.project, 'app');
    assert.equal(run.dest.agent, 'claude');
    assert.equal(run.prompt, 'implement export to CSV');
    assert.equal(run.meta.replyTo, 'orchestrator');
    assert.equal(run.meta.parentWork, 'lead');
    assert.equal(run.meta.usageWoken, true);
    assert.equal(deferStore(state.orchestra).entries[id].status, 'started');
    assert.equal(w.scheduler.list().length, 0, 'the timer is spent');
    await w.bus.tick([]);
    assert.equal(w.started.length, 1, 'it starts once');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('if the window still does not fit at the wake time the task waits for a new timer', async () => {
  const dir = mkdir();
  try {
    const state = freshState();
    const w = world(dir, state);
    const { id } = await w.delegate();
    const later = Date.now() + 3 * H;
    w.script.decisions = (t) => ({ id: t.id, decision: 'defer', until: later });
    makeDue(dir, state);
    await w.bus.tick([]);
    assert.equal(w.started.length, 0);
    const entry = deferStore(state.orchestra).entries[id];
    assert.equal(entry.status, 'waiting');
    assert.equal(entry.wakeAt, later);
    const timers = w.scheduler.list();
    assert.equal(timers.length, 1);
    assert.equal(timers[0].id, entry.schedId);
    assert.ok(Math.abs(timers[0].nextAt - later) < MIN);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('due tasks go in waves of the configured size, the rest wait one wave pause', async () => {
  const dir = mkdir();
  try {
    const state = freshState();
    const w = world(dir, state, { waveCfg: { waveSize: 2, wavePauseMs: 15 * MIN } });
    const ids = [];
    for (let i = 0; i < 5; i++) ids.push((await w.delegate({ text: `task ${i}` })).id);
    makeDue(dir, state);
    await w.bus.tick([]);
    assert.equal(w.started.length, 2, 'the first wave');
    assert.deepEqual(w.started.map(s => s.prompt), ['task 0', 'task 1']);
    const q = deferStore(state.orchestra);
    assert.ok(q.nextWaveAt > Date.now() + 10 * MIN);
    assert.equal(waitingDeferred(state.orchestra).length, 3);
    for (const e of waitingDeferred(state.orchestra)) assert.ok(e.wakeAt >= q.nextWaveAt - 1, 'not before the next wave');
    // the next wave
    q.nextWaveAt = 0; makeDue(dir, state);
    await w.bus.tick([]);
    assert.equal(w.started.length, 4);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('while the limit queue still has paused sessions the stored tasks wait', async () => {
  const dir = mkdir();
  try {
    const state = freshState();
    const w = world(dir, state);
    const { id } = await w.delegate();
    const until = Date.now() + 30 * MIN;
    w.script.hold = until;
    makeDue(dir, state);
    await w.bus.tick([]);
    assert.equal(w.started.length, 0);
    assert.equal(deferStore(state.orchestra).entries[id].wakeAt, until);
    w.script.hold = 0; makeDue(dir, state);
    await w.bus.tick([]);
    assert.equal(w.started.length, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a restart in the middle of the wait loses nothing: state and timer come back from disk', async () => {
  const dir = mkdir();
  try {
    const state = freshState();
    const before = world(dir, state);
    const { id } = await before.delegate({ reply: true });
    // the bot process dies and starts again: state is reloaded from its JSON, the scheduler from its file
    const reloaded = JSON.parse(JSON.stringify(state));
    const after = world(dir, reloaded);
    assert.equal(after.scheduler.list().length, 1);
    await after.bus.tick([]);
    assert.equal(after.started.length, 0, 'still waiting for the reset');
    assert.equal(waitingDeferred(reloaded.orchestra).length, 1);
    // the reset passes while the bot is down: on start the overdue timer fires at once
    makeDue(dir, reloaded);
    await after.bus.tick([]);
    assert.equal(after.started.length, 1);
    assert.equal(after.started[0].prompt, 'implement export to CSV');
    assert.equal(after.started[0].meta.replyTo, 'orchestrator');
    assert.equal(reloaded.orchestra.usageDefer.entries[id].status, 'started');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a restart between the wave and its bookkeeping does not start a task twice', async () => {
  const dir = mkdir();
  try {
    const state = freshState();
    const w = world(dir, state);
    await w.delegate();
    makeDue(dir, state);
    await w.bus.tick([]);
    const reloaded = JSON.parse(JSON.stringify(state)); // saved after the start
    const again = world(dir, reloaded);
    makeDue(dir, reloaded);
    await again.bus.tick([]);
    assert.equal(again.started.length, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('cancelling the timer cancels the stored task; a timer without a task is harmless', async () => {
  const dir = mkdir();
  try {
    const state = freshState();
    const w = world(dir, state);
    const { id } = await w.delegate();
    const entry = deferStore(state.orchestra).entries[id];
    entry.createdAt -= 10 * MIN;
    w.scheduler.cancel(entry.schedId);
    await w.bus.tick([]);
    assert.equal(entry.status, 'cancelled');
    assert.equal(w.started.length, 0);
    w.scheduler.schedule({ minutes: 1, reason: `usage-wake:ghost` });
    makeDue(dir, state);
    await w.bus.tick([]);
    assert.equal(w.started.length, 0);
    assert.equal(w.scheduler.list().length, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a start that keeps failing is given up after three tries', async () => {
  const dir = mkdir();
  try {
    const state = freshState();
    const w = world(dir, state);
    const { id } = await w.delegate();
    const entry = deferStore(state.orchestra).entries[id];
    w.bus.disable(); // dispatch refuses while the orchestrator is off
    entry.status = 'waiting';
    const { wake } = await import('../src/orchestra/usage-defer.mjs');
    let calls = 0;
    const deps = { schedule: r => ({ id: `t${++calls}`, ...r }), dispatch: () => { throw new Error('refused'); }, plan: () => null };
    for (let i = 0; i < 3; i++) { entry.wakeAt = 0; deferStore(state.orchestra).nextWaveAt = 0; await wake(state.orchestra, id, deps); }
    assert.equal(entry.status, 'failed');
    assert.equal(entry.tries, 3);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('/usage and the orchestrator line show postponed tasks and their wake time', () => {
  const now = Date.UTC(2026, 0, 5, 12, 0);
  const svc = createUsageService({ ledger: { records: () => [] }, getUsage: () => ({ fiveHour: { used: 0.8, resetsAt: now + 2 * H }, week: { used: 0.1, resetsAt: now + 3 * H * 24 } }), now: () => now });
  const deferred = [{ id: 'a', dest: { project: 'app' }, type: 'feature', wakeAt: now + 2 * H + WAKE_SLACK_MS, suggest: 'sonnet' }, { id: 'b', dest: { project: 'web' }, type: 'bug', wakeAt: now + 3 * H }];
  const snap = usageSnapshot(svc, { now, deferred });
  const text = usageText(snap, { tz: 'UTC' });
  assert.match(text, /Postponed until the window resets \(2\)/);
  assert.match(text, /app · feature · wakes at 14:01/);
  assert.match(text, /lighter model may fit: sonnet/);
  assert.match(contextLine(snap, { tz: 'UTC' }), /2 postponed tasks, the next wakes at 14:01/);
  assert.doesNotMatch(usageText(usageSnapshot(svc, { now }), { tz: 'UTC' }), /Postponed/);
});
