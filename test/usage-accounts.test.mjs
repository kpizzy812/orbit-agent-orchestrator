// Several Claude accounts: whose windows are shown, the usage endpoint, running session totals, a changed limit.
process.env.ORBIT_LANG = 'en';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { limitStore, recordUsage, usageFor, usageLine } from '../src/bot/limit-queue.mjs';
import { compactLedger, createLedger, perRunRecords, readRecords } from '../src/bot/usage-ledger.mjs';
import { fitWindow } from '../src/bot/usage-calibrate.mjs';
import { createUsageService } from '../src/bot/usage-plan.mjs';
import { contextLine, usageSnapshot, usageText } from '../src/bot/usage-report.mjs';
import { createUsageLogins, ownerOf, readLogin, USAGE_URL, windowsFromUsage } from '../src/bot/usage-login.mjs';

const MIN = 60_000, H = 60 * MIN, D = 24 * H;
const NOW = Date.UTC(2026, 11, 23, 12, 5);
const RESET = { a5: Date.UTC(2026, 11, 23, 13, 50), aW: Date.UTC(2026, 11, 28, 1), b5: Date.UTC(2026, 11, 23, 15, 30), bW: Date.UTC(2026, 11, 24, 10) };
const info = (u5, r5, uw, rw) => ({ unifiedWindows: { five_hour: { utilization: u5, resetsAt: r5 / 1000 }, seven_day: { utilization: uw, resetsAt: rw / 1000 } } });
const body = (u5, r5, uw, rw) => ({ five_hour: { utilization: u5, resets_at: new Date(r5).toISOString() }, seven_day: { utilization: uw, resets_at: new Date(rw).toISOString() }, seven_day_opus: null });
const row = (over) => ({ v: 1, kind: 'run', agent: 'claude', ok: true, sub: 'one', project: 'app', type: 'bug', ...over });
const opus = (usd, output = Math.round(usd * 1000)) => ({ opus: { input: 0, output, cacheRead: 0, cacheCreation: 0, usd } });

function twoAccounts(now = NOW) {
  const state = {};
  recordUsage(state, info(0.25, RESET.b5, 0.13, RESET.bW), NOW - 5 * MIN, 'two');
  recordUsage(state, info(0.39, RESET.a5, 0.35, RESET.aW), NOW - MIN, 'one');
  const service = createUsageService({ ledger: { records: () => [] }, getUsage: () => limitStore(state).usage, now: () => now,
    getAccounts: () => ['one', 'two'].map(sub => ({ sub, usage: usageFor(state, sub) })) });
  return { state, service };
}

test('the account that reported last does not hide the windows of the other one', () => {
  const { state, service } = twoAccounts();
  assert.equal(usageFor(state, 'two').week.used, 0.13);
  assert.equal(usageFor(state, 'one').week.used, 0.35);
  assert.match(usageLine(usageFor(state, 'two'), NOW, 'two'), /account two .*5 hours 25%, week 13%/);
  const text = usageText(usageSnapshot(service, { now: NOW }), { tz: 'UTC+3' });
  assert.match(text, /2 accounts, each with its own limits/);
  assert.match(text, /👤 one\n5 hours: 39% used.*resets 23\.12 16:50.*\nWeek: 35% used.*resets 28\.12 04:00/);
  assert.match(text, /👤 two\n5 hours: 25% used.*resets 23\.12 18:30.*\nWeek: 13% used.*resets 24\.12 13:00/);
  assert.match(text, /Reported by Claude at 15:00 \(5m ago\)/);
  const line = contextLine(usageSnapshot(service, { now: NOW }), { tz: 'UTC+3' });
  assert.match(line, /account one: 5 hours: 39% used.*; account two: 5 hours: 25% used/);
});

test('state written before per-account readings is still understood', () => {
  const state = { limitQueue: { usage: { sub: 'one', at: NOW, fiveHour: { used: 0.4, resetsAt: RESET.a5, at: NOW }, week: null } } };
  assert.equal(usageFor(state, 'one').fiveHour.used, 0.4);
  assert.equal(usageFor(state, 'two'), null);
});

// ---- the usage endpoint ------------------------------------------------------------------------------------------------

test('the endpoint answer is read as percent points and ISO resets', () => {
  assert.deepEqual(windowsFromUsage(body(45, RESET.a5, 36, RESET.aW)), info(0.45, RESET.a5, 0.36, RESET.aW));
  assert.equal(windowsFromUsage({ five_hour: null }), null);
  assert.equal(windowsFromUsage({ error: {} }), null);
});

test('a reading of a login is given to a token account only when the weekly reset is the same', () => {
  const weekReset = (id) => ({ one: RESET.aW, two: RESET.bW })[id];
  const rl = (rw) => info(0.1, RESET.a5, 0.2, rw);
  const candidates = ['one', 'two'];
  assert.equal(ownerOf(rl(RESET.aW), { candidates, weekReset }), 'one');
  assert.equal(ownerOf(rl(RESET.bW + 7 * D), { candidates, weekReset }), 'two', 'the next week of the same account');
  assert.equal(ownerOf(rl(RESET.aW + 3 * H), { candidates, weekReset }), null, 'an account the pool does not know');
  assert.equal(ownerOf(rl(RESET.aW), { candidates, weekReset: () => RESET.aW }), null, 'ambiguous');
  assert.equal(ownerOf(rl(RESET.aW), { direct: 'own', candidates, weekReset }), 'own');
});

function home(t, login = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-login-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, '.claude'));
  fs.writeFileSync(path.join(dir, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'fixture', expiresAt: NOW + H, scopes: ['user:inference', 'user:profile'], ...login } }));
  return dir;
}

test('an expired login or one without the profile scope is not used', (t) => {
  assert.equal(readLogin(path.join(home(t), '.claude'), NOW), 'fixture');
  assert.equal(readLogin(path.join(home(t, { expiresAt: NOW }), '.claude'), NOW), null);
  assert.equal(readLogin(path.join(home(t, { scopes: ['user:inference'] }), '.claude'), NOW), null);
  assert.equal(readLogin('/nonexistent', NOW), null);
});

test('logins: one request per login and three minutes, the account is matched, a refusal backs off and keeps the old reading', async (t) => {
  let at = NOW, reply = () => ({ ok: true, json: async () => body(45, RESET.a5, 36, RESET.aW) });
  const calls = [], got = [];
  const logins = createUsageLogins({
    subs: [{ id: 'one', configDir: null, token: null }, { id: 'two', configDir: null, token: 't' }], homeDir: home(t), ambientToken: () => true,
    weekReset: (id) => ({ one: RESET.aW, two: RESET.bW })[id], record: (id, rl) => got.push([id, rl.unifiedWindows.five_hour.utilization]),
    fetchImpl: async (url, opts) => { calls.push([url, opts.redirect]); return reply(); }, now: () => at,
  });
  await Promise.all([logins.refresh(), logins.refresh()]);
  await logins.refresh();
  assert.deepEqual(calls, [[USAGE_URL, 'error']]);
  assert.deepEqual(got, [['one', 0.45]]);
  at += 4 * MIN;
  reply = () => ({ ok: false, status: 429, headers: new Headers({ 'retry-after': '3600' }) });
  await logins.refresh();
  at += 50 * MIN;
  await logins.refresh();
  assert.equal(calls.length, 2, 'Retry-After is respected');
  assert.equal(got.length, 1);
});

test('without a token of its own the account owns the login', async (t) => {
  const got = [];
  const logins = createUsageLogins({ subs: [{ id: 'default', configDir: null, token: null }], homeDir: home(t), weekReset: () => null, record: (id) => got.push(id),
    fetchImpl: async () => ({ ok: true, json: async () => body(1, RESET.a5, 2, RESET.aW) }), now: () => NOW });
  await logins.refresh();
  assert.deepEqual(got, ['default']);
});

// ---- running totals of a session ------------------------------------------------------------------------------------------

test('a resumed session reports running totals: every line counts only its own run', (t) => {
  const lines = [row({ at: NOW - 5 * H, session: 's', usd: 10, models: opus(10) }), row({ at: NOW - 4 * H, session: 'x', usd: 3, models: opus(3) }),
    row({ at: NOW - 3 * H, session: 's', usd: 10.5, models: opus(10.5) }),
    row({ at: NOW - 2 * H, session: 's', usd: 12.5, models: { ...opus(11.5), haiku: { input: 5, output: 1, cacheRead: 0, cacheCreation: 0, usd: 1 } } }),
    row({ at: NOW - H, session: 's', usd: 2, models: opus(2) })]; // the counter started again
  const own = perRunRecords(lines);
  assert.deepEqual(own.map(r => r.usd), [10, 3, 0.5, 2, 2]);
  assert.equal(own[3].models.haiku.usd, 1);
  assert.equal(own[2].tok.output, 500);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-cum-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'ledger.jsonl');
  const old = [row({ at: NOW - 47 * D, session: 's', usd: 8, models: opus(8) }), row({ at: NOW - 46 * D, session: 's', usd: 9, models: opus(9) }), row({ at: NOW - 46 * D, session: 'gone', usd: 1, models: opus(1) })];
  fs.writeFileSync(file, [...old, ...lines].map(r => JSON.stringify(r)).join('\n'));
  const usd = () => createLedger(file, { now: () => NOW }).records().map(r => r.usd);
  assert.deepEqual(usd(), [1, 3, 0.5, 2, 2]);
  assert.equal(compactLedger(file, NOW, { minBytes: 1 }), true);
  assert.equal(readRecords(file).length, 6, 'the baseline of a live session is kept, the rest of the old lines is not');
  assert.deepEqual(usd(), [1, 3, 0.5, 2, 2]);
});

// ---- a changed limit and the estimate -----------------------------------------------------------------------------------------

// windows of 5 hours, $5 per run; the window holds `cap(k)` dollars
function windows(n, cap, sub = 'one') {
  const out = [];
  for (let k = 0; k < n; k++) {
    const begin = NOW - (n - k) * 6 * H;
    for (let i = 1; i <= 5; i++) {
      const at = begin + i * 50 * MIN;
      out.push(row({ sub, at, start: at - 5 * MIN, usd: 5, models: opus(5 + (i % 2) * 0.2), win: { five_hour: { u: Math.round(i * 5 / cap(k) * 100) / 100, r: (begin + 5 * H) / 1000 } }, winAt: at }));
    }
  }
  return out;
}

test('after a known change of the limits the capacity comes only from the windows since then', () => {
  const fit = (cap, limitChanges, n = 12) => fitWindow(windows(n, cap), { sub: 'one', now: NOW, opts: { limitChanges } });
  const change = NOW - 4 * 6 * H; // the last four of twelve windows
  const cap = k => (k < 8 ? 100 : 200);
  const usd = (est) => est.capacity.opus.usd;
  const before = fit(() => 100, []), after = fit(cap, [NOW - 90 * D, change, NOW + D]);
  assert.equal(before.changedAt, undefined);
  assert.equal(after.changedAt, change);
  // the same as if the ledger had started at the change
  const only = usd(fitWindow(windows(12, cap).filter(r => r.at >= change), { sub: 'one', now: NOW, opts: { limitChanges: [] } }));
  assert.ok(Math.abs(usd(after) / only - 1) < 0.1, `${only} ${usd(after)}`);
  assert.ok(usd(after) > usd(before) * 1.4, `${usd(before)} -> ${usd(after)}`);
  const early = fit(k => (k < 11 ? 100 : 200), [NOW - 6 * H]); // one window since the change: not enough
  assert.ok(early.draft && early.reasons.includes('limit-changed'));
});

test('an old reading gives an estimate from tokens that is marked as one and holds nothing back', () => {
  const now = NOW;
  const run = row({ at: now - 10 * MIN, start: now - 20 * MIN, usd: 20, models: opus(20) });
  const records = [...windows(12, () => 100), run];
  const usage = { sub: 'one', at: now - 2 * H, fiveHour: { used: 0.3, resetsAt: now + H, at: now - 2 * H }, week: null };
  const service = createUsageService({ ledger: { records: () => records }, getUsage: () => usage, now: () => now });
  const snap = usageSnapshot(service, { now });
  assert.ok(snap.wins.five_hour.estimate > 0.45 && snap.wins.five_hour.estimate < 0.56, `${snap.wins.five_hour.estimate}`);
  assert.equal(snap.wins.five_hour.left, null, 'the planner does not use it');
  assert.match(usageText(snap, { tz: 'UTC' }), /5 hours: ≈\d+% used \(estimate from tokens/);
  assert.match(contextLine(snap, { tz: 'UTC' }), /5 hours: ≈\d+% used \(estimate\)/);
});
