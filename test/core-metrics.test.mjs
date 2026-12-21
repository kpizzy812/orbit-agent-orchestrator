import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createCoreMetrics, metricsAnomalies, metricDelta, DAY, HOUR, RETENTION_LAG } from '../src/orchestra/core-metrics.mjs';
import { createOrchestra } from '../src/orchestra/orchestra.mjs';
import { createPrivacy } from '../src/private/privacy.mjs';
import { createMetricsMonitor, metricsContext, metricsView } from '../src/orchestra/metrics-view.mjs';

const epoch = Date.parse('2026-01-21T12:00:00.000Z');
const iso = ms => new Date(ms).toISOString();
const credential = 'fixture_metrics_read_only_token_v1';
const slug = 'demo-game';
const tickPeriod = (end, width) => ({
  from: iso(end - width), toExclusive: iso(end),
  newPlayers: 40, firstDeposits: 8, deposits: 12, repeatDeposits: 4, payouts: 2, referrals: 3,
  firstDepositAmount: '80', depositAmount: '100.000000000001', repeatDepositAmount: '20.000000000001', payoutAmount: '50', reinvestAmount: null,
  funnel: { from: iso(end - width - DAY), toExclusive: iso(end - DAY), visits: null, signups: 40, eligibleSignups: 40, firstDeposits: 8, session: 'ignored' },
  retention: { d1: { eligible: 20, returned: 8, percent: 99 }, d7: null },
  matureRetention: Object.fromEntries(Object.entries(RETENTION_LAG).map(([key, lag]) => [key, {
    from: iso(end - width - lag), toExclusive: iso(end - lag), eligible: 10, returned: 2, percent: 99,
  }])),
  email: 'ignored@example.org',
});
function fixture(end = epoch) {
  return { audience: 'real-players-v1', asOf: iso(end), projects: [{ slug, currency: 'USDT', phase: 'live', launchedAt: iso(end - 30 * DAY), lastDepositAt: iso(end - 2 * HOUR),
    day: tickPeriod(end, DAY), previousDay: tickPeriod(end - DAY, DAY), week: tickPeriod(end, 7 * DAY), previousWeek: tickPeriod(end - 7 * DAY, 7 * DAY),
    bearer: credential }], requestHeaders: { authorization: credential } };
}
const opts = { url: 'https://core.example.org', tokenFile: '/fixture/metrics-token', readToken: () => `${credential}\n`, now: () => epoch };

test('connector uses a read-only fixed GET path and projects only validated aggregate fields', async t => {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, authorization: req.headers.authorization });
    const requestUrl = new URL(req.url, 'http://localhost');
    const end = Date.parse(requestUrl.searchParams.get('asOf')) || epoch;
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(fixture(end)));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const core = createCoreMetrics({ ...opts, url: `http://127.0.0.1:${server.address().port}` });
  const [a, b] = await Promise.all([core.refresh(), core.refresh()]);
  assert.deepEqual(a, b);
  assert.equal(a.status, 'fresh');
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0], { method: 'GET', url: '/api/metrics/orbit', authorization: `Bearer ${credential}` });
  const { day } = a.snapshot.projects[0];
  assert.equal(day.retention.d1.percent, 40);
  assert.equal(day.retention.d7, null);
  assert.equal(day.matureRetention.d7.percent, 20);
  assert.equal(day.matureRetention.d7.toExclusive, iso(epoch - 8 * DAY));
  assert.equal(day.reinvestAmount, null);
  assert.doesNotMatch(JSON.stringify(a), /ignored|fixture_metrics/);
  const historical = await core.at(iso(epoch - DAY));
  assert.equal(historical.asOf, iso(epoch - DAY));
  assert.equal(new URL(requests[1].url, 'http://localhost').searchParams.get('asOf'), historical.asOf);
  assert.equal(await core.at(iso(epoch + DAY)), null);
  assert.equal(requests.length, 2);
});

test('connector rejects malformed or secret-echoing responses and never returns upstream errors', async () => {
  const invalidWindow = fixture();
  invalidWindow.projects[0].day.funnel.toExclusive = invalidWindow.asOf;
  const invalidRetention = fixture();
  invalidRetention.projects[0].day.matureRetention.d7.from = invalidRetention.asOf;
  const echoed = fixture();
  echoed.projects[0].slug = credential;
  const responses = [new Response(credential, { status: 401 }), new Response(JSON.stringify(invalidWindow)),
    new Response(JSON.stringify(echoed)), new Response(JSON.stringify(invalidRetention)), new Response('x'.repeat(600 * 1024))];
  for (const response of responses) {
    const core = createCoreMetrics({ ...opts, fetchImpl: async (target, request) => {
      assert.equal(target.origin, 'https://core.example.org');
      assert.equal(request.redirect, 'error');
      return response;
    } });
    assert.deepEqual(await core.refresh(), { status: 'unavailable' });
  }
  for (const url of ['http://core.example.org', 'https://core.example.org/other', 'https://user:pass@core.example.org', 'https://core.example.org/?q=1']) {
    const core = createCoreMetrics({ ...opts, url, fetchImpl: async () => assert.fail('must not fetch') });
    assert.deepEqual(await core.refresh(), { status: 'misconfigured' });
  }
});

test('an older or unfiltered Core response cannot enter the summary or journal', async () => {
  for (const audience of [undefined, 'all']) {
    const core = createCoreMetrics({ ...opts, fetchImpl: async () => Response.json({ ...fixture(), audience }) });
    assert.deepEqual(await core.refresh(), { status: 'unavailable' });
    assert.equal(await core.at(iso(epoch)), null);
  }
});

const stand = { slug: 'stand', currency: 'USDT', phase: 'prelaunch', deposits: 0, depositAmount: '0.000000000000' };

test('stand reports display an explicit real zero without QA amounts, stale comparisons or alerts', async () => {
  const data = fixture();
  // Even an extra stand ledger from a producer must not escape the allowlist.
  data.projects = [{ ...data.projects[0], ...stand, lastDepositAt: null, testBalance: '9999' }];
  const core = createCoreMetrics({ ...opts, fetchImpl: async () => Response.json(data) });
  const sample = await core.refresh();
  assert.deepEqual(sample.snapshot.projects, [stand]);
  assert.deepEqual((await core.at(data.asOf)).projects, [stand]);
  const view = { allowsProject: () => true, firstOwnerLaunch: () => epoch - 8 * DAY, inactiveHours: 1 };
  for (const project of [undefined, 'stand']) {
    assert.deepEqual(metricsView(sample, { ...view, project }).projects, [{ ...stand, anomalies: [] }]);
  }
  const prompt = metricsContext(sample, view);
  assert.match(prompt, /stand: not launched\. Real deposits: 0\. QA activity is excluded/);
  assert.doesNotMatch(prompt, /9999|100\.000|conversion|payouts|anomaly signal/);
  const sent = [];
  await createMetricsMonitor({ ...view, metrics: core, s: {}, save() {}, notify: async text => sent.push(text) })();
  assert.deepEqual(sent, []);
});

test('a stand does not hide a live project, and missing data is not a real zero', async () => {
  const data = fixture();
  data.projects.push(stand);
  const core = createCoreMetrics({ ...opts, fetchImpl: async () => Response.json(data) });
  const sample = await core.refresh();
  const view = { allowsProject: () => true };
  const rows = metricsView(sample, view).projects;
  assert.equal(rows[0].phase, 'live');
  assert.equal(rows[0].day.depositAmount, '100.000000000001');
  assert.equal(rows[1].phase, 'prelaunch');
  assert.equal(rows[1].deposits, 0);
  assert.doesNotMatch(metricsContext(sample, { allowsProject: project => project === slug }), /stand:|Real deposits: 0/);
  assert.doesNotMatch(metricsContext({ status: 'unavailable' }, view), /Real deposits: 0/);
  for (const bad of [{ ...stand, deposits: 1 }, { ...stand, depositAmount: '20' }, { ...data.projects[0], phase: undefined },
    { ...data.projects[0], launchedAt: iso(epoch + DAY) }, { ...data.projects[0], launchedAt: iso(epoch - HOUR) }]) {
    const invalid = createCoreMetrics({ ...opts, fetchImpl: async () => Response.json({ ...data, projects: [bad] }) });
    assert.deepEqual(await invalid.refresh(), { status: 'unavailable' });
  }
});

test('outage preserves last good sample as stale, then unavailable; alerts are not derived from stale data', async () => {
  let now = epoch, online = true, requests = 0;
  const core = createCoreMetrics({ ...opts, now: () => now, fetchImpl: async () => {
    requests++;
    if (!online) throw Error(`upstream: ${credential}`);
    return Response.json(fixture(now));
  } });
  assert.equal((await core.refresh()).status, 'fresh');
  online = false;
  now += 60_000;
  const stale = await core.refresh();
  assert.equal(stale.status, 'stale');
  assert.equal(stale.snapshot.asOf, iso(epoch));
  assert.equal((await core.refresh()).status, 'stale');
  assert.equal(requests, 2);
  assert.equal(metricsView(stale, { allowsProject: () => true, inactiveHours: 1 }).projects[0].anomalies, undefined);
  now += HOUR;
  assert.deepEqual(await core.refresh(), { status: 'unavailable' });
});

test('precise deltas, privacy filtering, and thresholded anomalies use like-for-like periods', () => {
  const snapshot = fixture();
  const row = snapshot.projects[0];
  row.lastDepositAt = iso(epoch - 12 * HOUR);
  row.day.depositAmount = '9007199254740993.000000000001';
  row.previousDay.depositAmount = '9007199254740993';
  row.day.payoutAmount = '20000000000000000';
  row.day.funnel.firstDeposits = 2;
  row.day.matureRetention.d7.returned = 1;
  assert.equal(metricDelta(row.day, row.previousDay).depositAmount, '0.000000000001');
  assert.equal(metricDelta(row.day, row.previousDay).conversionPp, -15);
  assert.equal(metricDelta(row.day, row.previousDay).reinvestAmount, null);
  assert.equal(metricDelta(row.day, row.previousDay, { matureRetention: true }).d7Pp, -10);
  assert.deepEqual(metricsAnomalies(row, snapshot.asOf, 12, epoch - 3 * DAY).map(x => x.kind), ['deposit_inactivity', 'conversion_drop', 'net_outflow']);
  assert.deepEqual(metricsAnomalies({ ...row, lastDepositAt: null, day: { ...row.day, payoutAmount: null, funnel: null } }, snapshot.asOf, 12), []);
  const sample = { status: 'fresh', snapshot };
  assert.equal(metricsView(sample, { allowsProject: () => false, project: slug }).status, 'project_unavailable');
  assert.doesNotMatch(metricsContext(sample, { allowsProject: () => false }), /demo-game|900719/);
  assert.match(metricsContext(sample, { allowsProject: () => true, inactiveHours: 12, firstOwnerLaunch: () => epoch - 3 * DAY }), /Core anomaly signal:/);
});

test('pre-launch anomalies are silent everywhere and only the launched project can alert', async () => {
  const snapshot = fixture();
  const row = snapshot.projects[0];
  row.lastDepositAt = null;
  row.day.funnel.firstDeposits = 0;
  row.day.payoutAmount = '200';
  snapshot.projects.push({ ...row, slug: 'not-live' });
  let launchAt = null, now = epoch;
  const messages = [], sample = { status: 'fresh', snapshot };
  const opts = { inactiveHours: 12, allowsProject: () => true, firstOwnerLaunch: project => project === slug ? launchAt : null };
  const tick = createMetricsMonitor({ ...opts, now: () => now, metrics: { refresh: async () => sample },
    s: {}, save() {}, notify: async text => messages.push(text) });
  await tick();
  assert.deepEqual(messages, []);
  assert.deepEqual(metricsView(sample, opts).projects.map(p => p.anomalies), [[], []]);
  assert.doesNotMatch(metricsContext(sample, opts), /anomaly signal/);
  launchAt = epoch - 3 * DAY;
  now += 60_000;
  await tick();
  assert.equal(messages.length, 1);
  assert.match(messages[0], /demo-game: no credited deposits for 72 h/);
  assert.match(messages[0], /conversion changed/);
  assert.doesNotMatch(messages[0], /not-live/);
  assert.deepEqual(metricsView(sample, opts).projects.map(p => p.anomalies.length), [3, 0]);
  assert.match(metricsContext(sample, opts), /Core anomaly signal:/);
});

test('inactivity starts at launch even without a first deposit; immature baselines cannot trigger drops', () => {
  const snapshot = fixture();
  const row = snapshot.projects[0];
  row.day.funnel.firstDeposits = 0;
  for (const lastDepositAt of [null, iso(epoch - 8 * DAY)]) {
    const signals = launched => metricsAnomalies({ ...row, lastDepositAt }, snapshot.asOf, 12, launched);
    assert.deepEqual(signals(epoch + 1), []);
    assert.deepEqual(signals(epoch - 12 * HOUR + 1), []);
    assert.deepEqual(signals(epoch - 12 * HOUR), [{ project: slug, kind: 'deposit_inactivity', hours: 12 }]);
    assert.deepEqual(signals(epoch - 3 * DAY + 1).map(s => s.kind), ['deposit_inactivity']);
    assert.deepEqual(signals(epoch - 3 * DAY).map(s => s.kind), ['deposit_inactivity', 'conversion_drop']);
  }
});

test('anomaly monitor retries failures, deduplicates across restart and rearms only on a fresh recovery', async () => {
  let now = epoch, attempts = 0, delivered = 0, healthy = false, status = 'fresh';
  const s = {}, snapshot = fixture();
  const deps = { s, firstOwnerLaunch: () => epoch - 3 * DAY, now: () => now, metrics: { refresh: async () => {
    snapshot.projects[0].lastDepositAt = iso(epoch - (healthy ? 1 : 13) * HOUR);
    return { status, snapshot };
  } }, save() {}, notify: async () => { if (!attempts++) throw Error('offline'); delivered++; } };
  let tick = createMetricsMonitor(deps);
  const poll = async () => { await tick(); now += 60_000; };
  await poll();
  await poll();
  assert.equal(delivered, 1);
  tick = createMetricsMonitor(deps);
  await poll();
  assert.equal(delivered, 1);
  healthy = true;
  status = 'stale';
  await poll();
  assert.equal(s.metricsAlerts.length, 1);
  status = 'fresh';
  await poll();
  assert.deepEqual(s.metricsAlerts, []);
  healthy = false;
  await poll();
  assert.equal(delivered, 2);
});


test('portfolio/tool/wake context are leader-only and respect sealed project policy', async () => {
  const state = { onboarding: { step: 'done' } };
  const privacy = createPrivacy({ state });
  const snapshot = fixture();
  snapshot.projects.push({ ...snapshot.projects[0], slug: 'sealed-game' });
  privacy.setPrivate('sealed-game', true);
  const core = createCoreMetrics({ ...opts, fetchImpl: async () => Response.json(snapshot) });
  const journal = { list: ({ visible }) => ['demo-game', 'sealed-game'].filter(visible.allowsProject) };
  const bus = createOrchestra({ state, privacy, save() {}, agents: () => ['agy'], sessions: () => [],
    memory: { context: () => '', tool: () => ({ items: [] }) },
    scheduler: { list: () => [] }, metrics: core, metricsJournal: journal });
  bus.configure({ chatId: 1, threadId: 0, agent: 'agy' });
  const { generation } = state.orchestra;
  const lead = { leader: true, generation };
  const worker = { leader: false, generation, projectKey: 'demo-game' };
  for (const action of ['metrics', 'metrics_journal']) await assert.rejects(bus.tool(worker, { action }), /Orchestrator only/);
  await assert.rejects(bus.tool({ ...lead, generation: 'old' }, { action: 'metrics' }), /Orchestration is off or has changed/);
  const portfolio = await bus.tool(lead, { action: 'metrics' });
  assert.deepEqual(portfolio.projects.map(p => p.slug), ['demo-game']);
  assert.deepEqual(await bus.tool(lead, { action: 'metrics', project: 'sealed-game' }), { status: 'project_unavailable' });
  assert.deepEqual(await bus.tool(lead, { action: 'metrics_journal' }), { launches: ['demo-game'] });
  const prompt = bus.context({ agentId: 'agy', orchestra: { ...lead, automatic: true } }, 'Wake-up');
  assert.match(prompt, /Core metrics at .*demo-game:.*D1\/D7 20%\/20%/s);
  assert.doesNotMatch(prompt, /sealed-game|fixture_metrics/);
  const voice = bus.voiceContext('What is the conversion?', null);
  assert.match(voice, /Core metrics at/);
  assert.doesNotMatch(voice, /orchestra_metrics|sealed-game/);
  const workerPrompt = bus.context({ projectKey: 'demo-game', agentId: 'agy', orchestra: worker }, 'Wake-up');
  assert.doesNotMatch(workerPrompt, /Core metrics at/);
});


test('current and historical polls do not contend for the single Core collection slot', async () => {
  const requests = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const core = createCoreMetrics({ ...opts, fetchImpl: async (target) => {
    const asOf = target.searchParams.get('asOf');
    requests.push(asOf);
    if (!asOf) await gate;
    return Response.json(fixture(asOf ? Date.parse(asOf) : epoch));
  } });
  const fresh = core.refresh();
  const then = iso(epoch - DAY);
  const past = core.at(then);
  assert.deepEqual(requests, [null]);
  release();
  assert.equal((await fresh).status, 'fresh');
  assert.equal((await past).asOf, then);
  assert.deepEqual(requests, [null, then]);
});
