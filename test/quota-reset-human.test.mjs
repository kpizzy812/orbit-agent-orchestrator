import test from 'node:test';
import assert from 'node:assert/strict';
import { cancelQuotaAutoResume, detectQuota, parseResetAt, quotaButtons, quotaMessage, recordQuotaPause, runQuotaAutoResumes,
  scheduleQuotaAutoResume } from '../src/bot/quota-pause.mjs';

const MSG = "You've hit your 5-hour limit · resets 12:30am (Europe/Berlin)";

test('human reset: 12-hour clock with named timezone', () => {
  // 2026-12-15 22:00Z = 23:00 Berlin (CET, UTC+1) -> next 00:30 Berlin = 23:30Z
  const now = Date.UTC(2026, 11, 15, 22, 0);
  assert.equal(parseResetAt(MSG, now), Date.UTC(2026, 11, 15, 23, 30));
  // after reset time -> next day
  assert.equal(parseResetAt(MSG, Date.UTC(2026, 11, 15, 23, 45)), Date.UTC(2026, 11, 16, 23, 30));
  // same-day later
  assert.equal(parseResetAt('resets 3pm (Europe/Berlin)', Date.UTC(2026, 11, 15, 10, 0)), Date.UTC(2026, 11, 15, 14, 0));
  assert.equal(parseResetAt('resets at 12pm (UTC)', Date.UTC(2026, 11, 15, 1, 0)), Date.UTC(2026, 11, 15, 12, 0));
  assert.equal(parseResetAt('resets 12am (UTC)', Date.UTC(2026, 11, 15, 1, 0)), Date.UTC(2026, 11, 16, 0, 0));
  assert.equal(parseResetAt('resets 3:05 PM (America/New_York)', Date.UTC(2026, 11, 15, 10, 0)), Date.UTC(2026, 11, 15, 20, 5));
  assert.equal(parseResetAt('resets Dec 16, 3am (Europe/Berlin)', Date.UTC(2026, 11, 15, 10, 0)), Date.UTC(2026, 11, 16, 2, 0));
});

test('human reset respects DST (summer Berlin = UTC+2)', () => {
  assert.equal(parseResetAt(MSG, Date.UTC(2026, 6, 1, 20, 0)), Date.UTC(2026, 6, 1, 22, 30));
});

test('human reset rejects unknown zone / missing zone / bad clock', () => {
  const now = Date.UTC(2026, 11, 15, 10, 0);
  assert.equal(parseResetAt('resets 12:30am (Mars/Base)', now), null);
  assert.equal(parseResetAt('resets 12:30am', now), null);
  assert.equal(parseResetAt('resets 13pm (UTC)', now), null);
  assert.equal(parseResetAt('resets 0am (UTC)', now), null);
});

test('subscription-limit message is recognised as quota with parsed reset', () => {
  const now = Date.UTC(2026, 11, 15, 22, 0);
  const q = detectQuota(1, MSG, '', now);
  assert.equal(q.until, Date.UTC(2026, 11, 15, 23, 30));
  assert.match(q.resetHint, /23:30 UTC/);
  assert.equal(detectQuota(0, MSG, '', now), null);
  assert.equal(detectQuota(1, 'some other failure', '', now), null);
});

function makePause(until) {
  const state = {};
  const p = recordQuotaPause(state, { chatId: 1, threadId: 5, jobKey: 'j', projectKey: 'pk', id: 7, agentId: 'claude' },
    { convId: 'c1', project: 'proj', until, now: 1000, id: 'p1' });
  return { state, p };
}

test('message and buttons show reset time and auto-resume button', () => {
  const until = Date.UTC(2026, 11, 15, 23, 30);
  const { p } = makePause(until);
  p.until = until; // recorded relative to real time in test; set explicitly
  assert.match(quotaMessage(p, 'Europe/Berlin'), /00:30/);
  const rows = quotaButtons(p).inline_keyboard.flat();
  assert.ok(rows.some(b => b.callback_data === 'qa:p1'));
  assert.ok(rows.some(b => b.callback_data === 'qp:p1'));
  delete p.until;
  assert.equal(quotaButtons(p).inline_keyboard.flat().length, 1);
});

test('auto-resume fires only after reset, once, and can be cancelled', async () => {
  const { state, p } = makePause(null);
  p.until = 100_000;
  assert.deepEqual(scheduleQuotaAutoResume(state, 'p1', 2, 5), { error: 'missing' });
  const r = scheduleQuotaAutoResume(state, 'p1', 1, 5, 2000);
  assert.equal(r.at, 160_000);
  const calls = [];
  const deps = { saveState() {}, enqueueTask: async (ctx, d) => { calls.push({ ctx, d }); return { taskId: 9 }; } };
  assert.deepEqual(await runQuotaAutoResumes(state, deps, 150_000), []);   // too early: not started blindly
  assert.equal(calls.length, 0);
  const res = await runQuotaAutoResumes(state, deps, 161_000);
  assert.equal(res.length, 1);
  assert.equal(res[0].ok, true);
  assert.equal(calls[0].d.explicitConvId, 'c1');
  assert.equal(calls[0].ctx.threadId, 5);
  assert.equal(p.status, 'continued');
  assert.deepEqual(await runQuotaAutoResumes(state, deps, 999_000), []);   // does not fire twice
  const other = makePause(null); other.p.until = 100_000;
  scheduleQuotaAutoResume(other.state, 'p1', 1, 5, 2000);
  assert.equal(cancelQuotaAutoResume(other.state, 'p1', 1, 5), true);
  assert.deepEqual(await runQuotaAutoResumes(other.state, deps, 999_000), []);
});

test('auto-resume retries on rejection, then falls back to manual', async () => {
  const { state, p } = makePause(null);
  p.until = 100_000;
  scheduleQuotaAutoResume(state, 'p1', 1, 5, 2000);
  const deps = { saveState() {}, enqueueTask: async () => ({ rejected: true }) };
  let now = 170_000;
  for (let i = 0; i < 3; i++) { await runQuotaAutoResumes(state, deps, now); now += 11 * 60_000; }
  assert.equal(p.status, 'waiting');
  assert.equal(p.autoAt, undefined);
  assert.deepEqual(await runQuotaAutoResumes(state, deps, now), []);
});

test('no auto-resume without a known reset', () => {
  const { state } = makePause(null);
  assert.deepEqual(scheduleQuotaAutoResume(state, 'p1', 1, 5, 2000), { error: 'nountil' });
});
