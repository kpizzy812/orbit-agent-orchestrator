import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DAY, RETENTION_LAG } from '../src/orchestra/core-metrics.mjs';
import { createMemory } from '../src/orchestra/memory-core.mjs';
import { createMetricsJournal } from '../src/orchestra/metrics-journal.mjs';

const launch = Date.parse('2026-10-15T12:34:56.789Z');
const iso = value => new Date(value).toISOString();
const owner = { owner: true };
const leader = { leader: true, allowsProject: project => project === 'orbit' };

function snapshot(asOf, { project = 'orbit', currency = 'USD', shift = DAY, anchor = asOf } = {}) {
  const end = Date.parse(anchor);
  const days = Math.round((end - launch) / DAY);
  const period = length => ({
    from: iso(end - length * DAY), toExclusive: anchor,
    newPlayers: 40 + days, firstDeposits: 1, deposits: 5, repeatDeposits: 2, payouts: null, referrals: 0,
    firstDepositAmount: null, depositAmount: `${9007199254740993n + BigInt(days)}.25`,
    repeatDepositAmount: '0.2', payoutAmount: null, reinvestAmount: null,
    funnel: { from: iso(end - length * DAY - shift), toExclusive: iso(end - shift),
      visits: 50, signups: 20, eligibleSignups: 20, firstDeposits: 2 + days },
    retention: { d1: { eligible: 10, returned: 8 }, d7: { eligible: 10, returned: 9 } },
    matureRetention: Object.fromEntries(Object.entries(RETENTION_LAG).map(([kind, lag]) => {
      const returned = 2 + Math.max(0, days - lag / DAY);
      return [kind, { from: iso(end - length * DAY - lag), toExclusive: iso(end - lag), eligible: 10, returned, percent: returned * 10 }];
    })),
  });
  return { asOf: anchor, projects: [{ slug: project, currency, day: period(1), week: period(7),
    previousDay: null, previousWeek: null }] };
}

function setup(t, at = request => snapshot(request), options) {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-metrics-journal-'));
  let time = launch;
  let memory, journal;
  const calls = [];
  function open() {
    memory = createMemory(dir, { now: () => time });
    journal = createMetricsJournal({ memory, metrics: { at(asOf) { calls.push(asOf); return at(asOf); } }, now: () => time, ...options });
  }
  open();
  t.after(() => { memory.close(); rmSync(dir, { recursive: true, force: true }); });
  return {
    get memory() { return memory; }, get journal() { return journal; }, calls,
    move: value => { time = value; }, reopen() { memory.close(); open(); },
    add(project = 'orbit', text = 'decision Ship the guided registration') {
      return Number(/#(\d+)/.exec(memory.command(project, text))[1]);
    },
    record(overrides) {
      return journal.record({ project: 'orbit', decisionId: 1, launchId: 'release/v1.0', source: 'owner', launchedAt: launch, ...overrides });
    },
    list(args) { return journal.list({ visible: owner, ...args }); },
  };
}

test('only confirmed events for exact project decision cards write durable, immutable launches', async t => {
  const run = setup(t);
  assert.equal(run.journal.firstOwnerLaunch('orbit'), null);
  const decisionId = run.add(), wrongProject = run.add('other'), nonDecision = run.add('orbit', 'lesson Keep forms simple');
  const global = run.add('orbit', 'global decision Rewrite the landing page');
  const invalidDecision = { ok: false, code: 'invalid-decision' }, invalidLaunch = { ok: false, code: 'invalid-launch' };
  for (const id of [999, wrongProject, nonDecision, global]) assert.deepEqual(run.record({ decisionId: id }), invalidDecision);
  assert.deepEqual(run.record({ project: 'other', decisionId }), invalidDecision);
  assert.deepEqual(run.record({ project: 'Orbit', decisionId }), invalidLaunch);
  assert.deepEqual(run.record({ project: 'global', decisionId: global }), invalidLaunch);
  assert.deepEqual(run.record({ source: 'ci', decisionId }), invalidLaunch);
  assert.deepEqual(run.record({ launchId: 'https://example.test/a', decisionId }), invalidLaunch);
  assert.deepEqual(run.record({ launchedAt: launch + 1, decisionId }), invalidLaunch);
  run.memory.finish({ project: 'orbit', agent: 'demo', taskId: 'a', ok: true, answer: 'Success' });
  assert.deepEqual(run.list(), []);
  assert.deepEqual(run.record({ decisionId, feature: 'Guided registration' }), { ok: true, created: true });
  run.reopen();
  run.move(launch + DAY);
  assert.deepEqual(run.record({ decisionId, source: 'trusted-bot', launchedAt: launch + DAY }), { ok: true, created: false });
  assert.deepEqual(run.record({ decisionId: wrongProject, project: 'other', source: 'trusted-bot', launchedAt: iso(launch) }), { ok: true, created: true });
  assert.deepEqual(run.record({ decisionId, launchId: 'release/v1.1' }), { ok: true, created: true });
  const [entry] = run.list({ project: 'orbit', decisionId, limit: 1 });
  assert.equal(entry.launchedAt, iso(launch));
  assert.equal(entry.feature, 'Guided registration');
  assert.equal(entry.source, 'owner');
  assert.equal(run.journal.firstOwnerLaunch('orbit'), launch);
  assert.equal(run.journal.firstOwnerLaunch('other'), null);
  assert.equal(run.journal.firstOwnerLaunch('missing'), null);
  assert.equal(run.list({ project: 'orbit', decisionId }).length, 2);
});

test('compares exact 24h and 7d windows, with later aligned funnels and durable nulls', async t => {
  const run = setup(t);
  run.add();
  run.record();
  assert.deepEqual(await run.journal.tick(), { requests: 1, captured: 2, retried: 0, expired: 0 });
  const initial = run.list()[0];
  assert.equal(initial.basis, 'historical-reconstruction');
  assert.match(initial.caveat, /not final retention/);
  assert.equal(initial.windows['24h'].before.asOf, iso(launch));
  assert.equal(initial.windows['24h'].after.asOf, iso(launch + DAY));
  assert.equal(initial.windows['7d'].after.asOf, iso(launch + 7 * DAY));
  assert.equal(initial.windows['7d'].status, 'pending');
  assert.equal(initial.windows['24h'].delta, null);
  run.move(launch + DAY);
  await run.journal.tick();
  let daily = run.list()[0].windows['24h'];
  assert.equal(daily.status, 'complete');
  assert.equal(daily.funnelStatus, 'pending');
  assert.equal(daily.delta.depositAmount, '1');
  assert.equal(daily.delta.newPlayers, 1);
  assert.equal(daily.delta.payoutAmount, null);
  assert.equal(daily.delta.conversionPp, null);
  assert.equal(daily.delta.d1Pp, null);
  assert.equal(daily.delta.d7Pp, null);
  assert.deepEqual(daily.retentionStatus, { d1: 'pending', d7: 'pending' });
  assert.equal(daily.after.metrics.funnel, null);
  assert.equal(daily.after.metrics.matureRetention, undefined);
  assert.deepEqual(daily.after.metrics.retention, { d1: null, d7: null });
  run.reopen();
  run.move(launch + 2 * DAY);
  await run.journal.tick();
  daily = run.list()[0].windows['24h'];
  assert.equal(daily.funnelStatus, 'complete');
  assert.equal(daily.after.metrics.funnel.from, iso(launch));
  assert.equal(daily.after.metrics.funnel.toExclusive, iso(launch + DAY));
  assert.equal(daily.after.funnel.asOf, iso(launch + 2 * DAY));
  assert.equal(daily.delta.conversionPp, 5);
  assert.equal(daily.delta.d1Pp, null);
  run.move(launch + 8 * DAY);
  await run.journal.tick();
  let windows = run.list()[0].windows, weekly = windows['7d'];
  daily = windows['24h'];
  assert.deepEqual(daily.retentionStatus, { d1: 'complete', d7: 'pending' });
  assert.equal(daily.after.retention.d1.asOf, iso(launch + 3 * DAY));
  assert.equal(daily.after.metrics.retention.d1.from, iso(launch));
  assert.equal(daily.after.metrics.retention.d1.toExclusive, iso(launch + DAY));
  assert.equal(daily.delta.d1Pp, 10);
  assert.equal(daily.delta.d7Pp, null);
  assert.equal(weekly.status, 'complete');
  assert.equal(weekly.funnelStatus, 'complete');
  assert.equal(weekly.delta.newPlayers, 7);
  assert.equal(weekly.delta.conversionPp, 35);
  assert.equal(weekly.before.metrics.from, iso(launch - 7 * DAY));
  assert.equal(weekly.after.metrics.from, iso(launch));
  assert.deepEqual(weekly.retentionStatus, { d1: 'pending', d7: 'pending' });
  run.move(launch + 9 * DAY);
  await run.journal.tick();
  windows = run.list()[0].windows;
  assert.equal(windows['24h'].delta.d7Pp, 10);
  assert.equal(windows['7d'].delta.d1Pp, 70);
  assert.equal(windows['7d'].delta.d7Pp, null);
  run.move(launch + 15 * DAY);
  await run.journal.tick();
  run.reopen();
  weekly = run.list()[0].windows['7d'];
  assert.deepEqual(weekly.retentionStatus, { d1: 'complete', d7: 'complete' });
  assert.equal(weekly.after.retention.d7.asOf, iso(launch + 15 * DAY));
  assert.equal(weekly.after.metrics.retention.d7.from, iso(launch));
  assert.equal(weekly.after.metrics.retention.d7.toExclusive, iso(launch + 7 * DAY));
  assert.equal(weekly.delta.d7Pp, 70);
  assert.deepEqual(run.calls, [0, 1, 2, 3, 7, 8, 9, 15].map(days => iso(launch + days * DAY)));
});

test('privacy gates all journal reads and memory show/export, including pagination', async t => {
  const run = setup(t);
  const orbit = run.add(), sealed = run.add('sealed');
  run.record({ decisionId: orbit });
  run.record({ project: 'sealed', decisionId: sealed, launchId: 'restricted-release' });
  assert.deepEqual(run.journal.list(), []);
  assert.deepEqual(run.list({ visible: { leader: true } }), []);
  assert.deepEqual(run.list({ visible: { leader: false, allowsProject: () => true } }), []);
  assert.deepEqual(run.list({ visible: leader, project: 'sealed' }), []);
  assert.deepEqual(run.list({ visible: leader, decisionId: sealed }), []);
  assert.deepEqual(run.list({ visible: leader, limit: 1 }).map(row => row.project), ['orbit']);
  assert.deepEqual(run.list({ visible: leader, offset: 1 }), []);
  const prefix = run.memory.command('orbit', `show ${orbit}`);
  assert.doesNotMatch(prefix, /release\/v1\.0/);
  assert.match(run.memory.command('orbit', `show ${orbit}`, { visible: owner }), /release\/v1\.0.*24h: pending.*7d: pending/);
  assert.doesNotMatch(run.memory.command('sealed', `show ${sealed}`, { visible: leader }), /restricted-release/);
  assert.equal(JSON.parse(run.memory.command('sealed', 'export', { visible: leader })).decisionLaunches, undefined);
  assert.equal(JSON.parse(run.memory.command('sealed', 'export', { visible: owner })).decisionLaunches[0].launchId, 'restricted-release');
  assert.equal(JSON.parse(run.memory.command('orbit', 'global export', { visible: owner })).decisionLaunches, undefined);
  assert.doesNotMatch(run.memory.context({ project: 'orbit', query: 'registration' }), /release\/v1\.0/);
});

test('rejects stale timestamps, missing projects and unaligned funnel coverage; never mixes currencies', async t => {
  const run = setup(t, asOf => {
    if (asOf === iso(launch + 7 * DAY)) return snapshot(asOf, { anchor: iso(launch) });
    if (asOf === iso(launch + 8 * DAY)) return snapshot(asOf, { project: 'other' });
    return snapshot(asOf, { currency: asOf === iso(launch) ? 'USD' : 'EUR', shift: 2 * DAY });
  });
  run.add();
  run.record();
  run.move(launch + 8 * DAY);
  await run.journal.tick();
  const daily = run.list()[0].windows['24h'], weekly = run.list()[0].windows['7d'];
  assert.equal(daily.status, 'currency-mismatch');
  assert.equal(daily.before.currency, 'USD');
  assert.equal(daily.after.currency, 'EUR');
  assert.equal(daily.delta, null);
  assert.equal(daily.funnelStatus, 'pending');
  assert.equal(daily.after.metrics.funnel, null);
  assert.equal(weekly.status, 'pending');
  assert.equal(weekly.after.metrics, null);
  assert.equal(weekly.after.funnel.metrics, null);
});

test('rejects unaligned before and after retention without delaying cash or funnel', async t => {
  const run = setup(t, asOf => {
    const result = snapshot(asOf);
    const mature = result.projects[0].day.matureRetention;
    if (asOf === iso(launch + RETENTION_LAG.d1)) mature.d1.from = iso(Date.parse(mature.d1.from) + 1);
    if (asOf === iso(launch + DAY + RETENTION_LAG.d7)) mature.d7.toExclusive = iso(Date.parse(mature.d7.toExclusive) - 1);
    return result;
  });
  run.add();
  run.record();
  run.move(launch + 3 * DAY);
  await run.journal.tick();
  run.move(launch + 9 * DAY);
  await run.journal.tick();
  const { before, after, status, funnelStatus, retentionStatus, delta } = run.list()[0].windows['24h'];
  assert.equal(status, 'complete');
  assert.equal(funnelStatus, 'complete');
  assert.deepEqual(retentionStatus, { d1: 'pending', d7: 'pending' });
  assert.equal(before.metrics.retention.d1, null);
  assert.equal(after.metrics.retention.d1.returned, 3);
  assert.equal(before.metrics.retention.d7.returned, 2);
  assert.equal(after.metrics.retention.d7, null);
  assert.equal(delta.d1Pp, null);
  assert.equal(delta.d7Pp, null);
  assert.equal(delta.depositAmount, '1');
  assert.equal(delta.conversionPp, 5);
});

test('persists backoff and expiry, retries original anchors, and does not erase captured samples', async t => {
  let available = false;
  const run = setup(t, asOf => available && asOf === iso(launch) ? snapshot(asOf) : null);
  run.add();
  run.record();
  assert.equal((await run.journal.tick()).retried, 2);
  available = true;
  run.move(launch + 4 * 60_000);
  run.reopen();
  assert.equal((await run.journal.tick()).requests, 0);
  run.move(launch + 5 * 60_000);
  assert.equal((await run.journal.tick()).captured, 2);
  run.move(launch + 30 * DAY);
  assert.equal((await run.journal.tick()).expired, 14);
  const { before, after, status, funnelStatus, retentionStatus, delta } = run.list()[0].windows['24h'];
  assert.equal(status, 'unavailable');
  assert.equal(funnelStatus, 'unavailable');
  assert.deepEqual(retentionStatus, { d1: 'unavailable', d7: 'unavailable' });
  assert.equal(before.status, 'captured');
  assert.equal(after.status, 'expired');
  assert.equal(after.metrics, null);
  assert.equal(delta, null);
  run.reopen();
  run.move(launch + 24 * DAY);
  assert.equal((await run.journal.tick()).requests, 0);
  assert.deepEqual(run.calls, [iso(launch), iso(launch)]);
});

test('one bounded, single-flight backlog run; hung requests time out and cannot be hammered', async t => {
  const run = setup(t, () => new Promise(() => {}), { maxRequests: 1, maxRuntimeMs: 250 });
  run.add();
  for (let i = 0; i < 40; i++) run.record({ launchId: `v1-${i}`, launchedAt: launch - i });
  const work = run.journal.tick();
  assert.equal(run.journal.tick(), work);
  const result = await work;
  assert.equal(result.requests, 1);
  assert.ok(result.retried >= 1 && result.retried <= 2);
  assert.equal((await run.journal.tick()).requests, 0);
  assert.equal(run.calls.length, 1);
  assert.equal(run.list({ limit: 15, offset: 35 }).length, 5);
});
