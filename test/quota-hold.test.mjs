import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createScheduler } from '../src/orchestra/orchestra-scheduler.mjs';
import { createOrchestra } from '../src/orchestra/orchestra.mjs';
import { clearQuotaHold, detectQuota, parseResetAt, quotaHeldUntil, recordQuotaHold } from '../src/bot/quota-pause.mjs';

const T0 = Date.UTC(2026, 11, 13, 12, 0, 0);
const H = 3600000;

test('reset time is parsed only when unambiguous', () => {
  assert.equal(parseResetAt('usage limit reached, resets in 2h 30m', T0), T0 + 2.5 * H);
  assert.equal(parseResetAt('quota exceeded. Try again in 45 minutes', T0), T0 + 0.75 * H);
  assert.equal(parseResetAt('limit resets at 3pm UTC', T0), Date.UTC(2026, 11, 13, 15));
  assert.equal(parseResetAt('limit resets at 11:00 UTC', T0), Date.UTC(2026, 11, 14, 11)); // already passed: tomorrow
  assert.equal(parseResetAt('quota exhausted, resets 2026-12-13T18:00:00Z', T0), Date.UTC(2026, 11, 13, 18));
  assert.equal(parseResetAt(`limit reached|${(T0 + H) / 1000}`, T0), T0 + H);
  assert.equal(parseResetAt('limit resets at 3pm', T0), null);                       // no zone
  assert.equal(parseResetAt('limit resets tomorrow morning', T0), null);
  assert.equal(parseResetAt('limit resets at 2026-12-13T18:00:00', T0), null);       // ISO without a zone
  assert.equal(parseResetAt('resets in 30 days', T0), null);                         // too far away
  assert.equal(parseResetAt('resets in 5 fortnights', T0), null);
  assert.equal(detectQuota(1, 'usage limit reached, resets in 2h', '', T0).until, T0 + 2 * H);
  assert.equal(detectQuota(1, 'usage limit reached', '', T0).until, null);
});

test('hold is per agent, expires by clock, survives JSON reload and clears on success', () => {
  const state = {};
  assert.equal(recordQuotaHold(state, 'claude', T0 - 1, T0), null);
  recordQuotaHold(state, 'claude', T0 + H, T0);
  const reloaded = JSON.parse(JSON.stringify(state));
  assert.equal(quotaHeldUntil(reloaded, 'claude', T0 + 1), T0 + H);
  assert.equal(quotaHeldUntil(reloaded, 'codex', T0 + 1), 0);
  assert.equal(quotaHeldUntil(reloaded, 'claude', T0 + H), 0);
  assert.equal(reloaded.quotaHolds.claude, undefined);
  assert.equal(clearQuotaHold(state, 'claude'), true);
  assert.equal(quotaHeldUntil(state, 'claude', T0), 0);
});

function setup(t, agent = 'claude') {
  const dir = mkdtempSync(join(tmpdir(), 'quota-hold-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let now = T0;
  t.mock.method(Date, 'now', () => now);
  const state = { onboarding: { step: 'done' }, quotaHolds: {} };
  const submitted = [];
  const scheduler = createScheduler(dir);
  const make = (sched = scheduler) => {
    const bus = createOrchestra({ state, save() {}, scheduler: sched, memory: { finish() {} }, agents: () => ['claude', 'codex'],
      sessions: () => [], projects: () => [], submit: (d, text, meta) => { submitted.push({ agent: d.agent, text, meta }); return { taskId: submitted.length }; } });
    bus.configure({ chatId: 1, threadId: 0, agent });
    return bus;
  };
  return { state, submitted, scheduler, dir, make, advance: ms => { now += ms; }, dispatchManual: bus => bus.dispatch(bus.leader(), 'owner question', {}) };
}

test('incident: repeating timer does not launch the held agent every tick; fires once after reset', async t => {
  const { state, submitted, scheduler, make, advance } = setup(t);
  const bus = make();
  scheduler.schedule({ minutes: 25, repeatMinutes: 25, reason: 'nightly cycle' });
  recordQuotaHold(state, 'claude', T0 + 3 * H, T0);
  for (let i = 0; i < 6; i++) { advance(25 * 60000); await bus.tick([]); } // 2.5 hours
  assert.equal(submitted.length, 0);
  assert.equal(scheduler.list().length, 1);
  advance(40 * 60000); // 3h 10m: the reset has passed
  await bus.tick([]);
  assert.equal(submitted.length, 1);
  assert.match(submitted[0].text, /nightly cycle/);
  await bus.tick([]);
  assert.equal(submitted.length, 1); // no duplicates at the same moment
});

test('one-shot event is not lost, survives scheduler reopen (restart), and is not duplicated', async t => {
  const { state, submitted, dir, scheduler, make, advance } = setup(t);
  scheduler.schedule({ minutes: 5, reason: 'one-off' });
  recordQuotaHold(state, 'claude', T0 + 2 * H, T0);
  advance(10 * 60000);
  await make().tick([]);
  assert.equal(submitted.length, 0);
  const restarted = make(createScheduler(dir)); // restart: the state is read from disk
  advance(H);
  await restarted.tick([]);
  assert.equal(submitted.length, 0);
  advance(H);
  await restarted.tick([]);
  assert.equal(submitted.length, 1);
  advance(H);
  await restarted.tick([]);
  assert.equal(submitted.length, 1);
});

test('manual requests, agent switch and other agents are not blocked', async t => {
  const { state, submitted, scheduler, make, advance, dispatchManual } = setup(t);
  const bus = make();
  state.orchestra.enabled = true;
  recordQuotaHold(state, 'claude', T0 + 5 * H, T0);
  await dispatchManual(bus);
  assert.equal(submitted.length, 1);
  scheduler.schedule({ minutes: 1, reason: 'timer' });
  advance(2 * 60000);
  bus.configure({ chatId: 1, threadId: 0, agent: 'codex' });
  await bus.tick([]);
  assert.equal(submitted.at(-1).agent, 'codex');
  assert.match(submitted.at(-1).text, /timer/);
});

test('ordinary delivery failures keep the old exponential backoff', async t => {
  const { scheduler, advance } = setup(t);
  scheduler.schedule({ minutes: 1, reason: 'x' });
  advance(60000);
  await scheduler.tick([], async () => { throw new Error('boom'); });
  assert.equal(scheduler.list()[0].pending.failures, 1);
});

const FULL = (53 * 3600 + 34 * 60 + 40) * 1000; // 53h34m40s

test('full reset term is shown, not a truncated 53h', () => {
  const quota = detectQuota(1, 'usage limit reached, resets in 53h34m40s', '', T0);
  assert.equal(quota.until, T0 + FULL);
  assert.match(quota.resetHint, /^in 53h 34m 40s \(until 15\.12 17:34 UTC\)$/);
  assert.match(detectQuota(1, 'quota exceeded, try again in 53h 34m 40s', '', T0).resetHint, /53h 34m 40s/);
});

async function deferred(t) {
  const ctx = setup(t);
  const bus = ctx.make();
  ctx.scheduler.schedule({ minutes: 5, reason: 'one-off' });
  recordQuotaHold(ctx.state, 'claude', T0 + FULL, T0);
  ctx.advance(10 * 60000);
  await bus.tick([]);
  assert.equal(ctx.submitted.length, 0);
  assert.equal(ctx.scheduler.list()[0].pending.retryAt, T0 + FULL);
  return { ...ctx, bus };
}

test('manual success before reset clears hold and the deferred timer resumes once on next tick', async t => {
  const { state, submitted, scheduler, bus, advance } = await deferred(t);
  advance(3600000);
  await bus.tick([]);
  assert.equal(submitted.length, 0); // still paused
  clearQuotaHold(state, 'claude');   // a successful manual run (as in bot.mjs)
  await bus.tick([]);
  assert.equal(submitted.length, 1);
  assert.match(submitted[0].text, /one-off/);
  await bus.tick([]);
  assert.equal(submitted.length, 1);
  assert.equal(scheduler.list().length, 0);
});

test('switching to another available leader resumes the timer on that leader without auto-switch', async t => {
  const { submitted, bus, advance } = await deferred(t);
  advance(60000);
  await bus.tick([]);
  assert.equal(submitted.length, 0); // the leader itself does not change
  bus.configure({ chatId: 1, threadId: 0, agent: 'codex' });
  await bus.tick([]);
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].agent, 'codex');
});

test('deferral follows an updated hold and survives restart; normal backoff untouched', async t => {
  const { state, submitted, dir, make, advance, scheduler } = await deferred(t);
  recordQuotaHold(state, 'claude', T0 + 2 * H, T0); // the reset time was refined
  const restarted = make(createScheduler(dir));
  advance(60000);
  await restarted.tick([]);
  assert.equal(createScheduler(dir).list()[0].pending.retryAt, T0 + 2 * H);
  advance(2 * H);
  await restarted.tick([]);
  assert.equal(submitted.length, 1);
  // an ordinary failure gets no deferred and is not released
  scheduler.schedule({ minutes: 1, reason: 'y' });
  advance(60000);
  await scheduler.tick([], async () => { throw new Error('boom'); });
  const failing = scheduler.list().find(r => r.reason === 'y');
  assert.equal(failing.pending.failures, 1);
  assert.equal(failing.pending.deferred, undefined);
  assert.equal(scheduler.resumeDeferred(() => 0), 0);
});
