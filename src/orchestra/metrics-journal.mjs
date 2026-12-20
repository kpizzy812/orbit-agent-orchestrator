import { DAY, RETENTION_LAG, metricDelta, validMetricSlug } from './core-metrics.mjs';
import { canReadDecisionLaunches, decisionWindowStatus } from './memory-core.mjs';

const RETRY_START = 5 * 60_000;
const RETRY_MAX = DAY / 2;
const RETRY_GRACE = 14 * DAY;
const RETENTION_KINDS = Object.keys(RETENTION_LAG);
const SAMPLE_LAGS = { period: 0, funnel: DAY, ...RETENTION_LAG };
const BATCH_SIZE = 32;
const SOURCES = new Set(['owner', 'trusted-bot']);
const BASIS = 'historical-reconstruction';
const CAVEAT = 'Historical comparisons are not causal. Funnel, D1 and D7 cohorts match their original windows and are sampled independently with 24h, 2d and 8d maturity lags. D1/D7 measure eligible signups in those aligned windows, not final retention of the full post-launch cohort.';
const iso = value => new Date(value).toISOString();
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const decisionNumber = value => typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
const validDecision = id => Number.isSafeInteger(id) && id > 0;
const projectSlug = value => value !== 'global' && validMetricSlug(value);
const launchReference = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(value) && !value.includes('://');
const validFeature = value => typeof value === 'string' && value.length <= 160 && value.isWellFormed() && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value);
const MAX_LAUNCH_TIME = Date.parse('9999-12-31T23:59:59.999Z') - (7 * DAY + Math.max(...Object.values(SAMPLE_LAGS)) + RETRY_GRACE);

function timestamp(value) {
  if (Number.isSafeInteger(value)) return value;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(value)) return NaN;
  const time = Date.parse(value);
  return Number.isFinite(time) && (iso(time) === value || iso(time).replace('.000Z', 'Z') === value) ? time : NaN;
}

function samplesFor(launchedAt) {
  return [1, 7].flatMap(windowDays => [0, 1].flatMap(isAfter => Object.entries(SAMPLE_LAGS).map(([kind, lag]) => {
    const asOf = launchedAt + isAfter * windowDays * DAY;
    const requestAt = asOf + lag;
    return { windowDays, isAfter, kind, asOf, requestAt, expiresAt: requestAt + RETRY_GRACE };
  })));
}

function basePeriod({ funnel, retention, matureRetention, ...metrics }) { return metrics; }

function extractSample(snapshot, row) {
  if (snapshot?.asOf !== iso(row.requestAt) || !Array.isArray(snapshot.projects)) return null;
  const project = snapshot.projects.find(p => p?.slug === row.project);
  if (typeof project?.currency !== 'string' || !/^[A-Z0-9]{2,12}$/.test(project.currency)) return null;
  const period = row.windowDays === 1 ? project.day : project.week;
  if (!object(period)) return null;
  if (row.kind === 'period') return { currency: project.currency, sample: basePeriod(period) };
  const cohort = row.kind === 'funnel' ? period.funnel : period.matureRetention?.[row.kind];
  if (!object(cohort) || timestamp(cohort.from) !== row.asOf - row.windowDays * DAY || timestamp(cohort.toExclusive) !== row.asOf) return null;
  return { currency: project.currency, sample: cohort };
}

const cohortView = ({ status, requestAt, currency, sample }) => ({ status, asOf: iso(requestAt), currency, metrics: sample });

function endpoint({ period, funnel, ...retentionSamples }) {
  const retention = Object.fromEntries(RETENTION_KINDS.map(kind => [kind, cohortView(retentionSamples[kind] ?? {
    status: 'expired', requestAt: period.asOf + RETENTION_LAG[kind], currency: null, sample: null,
  })]));
  return {
    asOf: iso(period.asOf), status: period.status, currency: period.currency,
    metrics: period.sample === null ? null : { ...basePeriod(period.sample), funnel: period.currency === funnel.currency ? funnel.sample : null,
      retention: Object.fromEntries(Object.entries(retention).map(([kind, cohort]) => [kind, period.currency === cohort.currency ? cohort.metrics : null])) },
    funnel: cohortView(funnel), retention,
  };
}

function windowComparison(samples) {
  const before = endpoint(samples.before), after = endpoint(samples.after);
  const status = decisionWindowStatus(before, after);
  const funnelStatus = decisionWindowStatus(before.funnel, after.funnel);
  const retentionStatus = Object.fromEntries(RETENTION_KINDS.map(kind => [kind, decisionWindowStatus(before.retention[kind], after.retention[kind])]));
  // The financial comparison is independent; cohort deltas stay null until
  // both cohorts are aligned and compatible with the matching base periods.
  const delta = status === 'complete' ? metricDelta(after.metrics, before.metrics) : null;
  return { status, funnelStatus, retentionStatus, before, after, delta };
}

async function readBeforeDeadline(metrics, asOf, remainingMs) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(() => metrics.at(asOf)),
      new Promise(resolve => { timer = setTimeout(resolve, remainingMs, null); }),
    ]);
  } catch { return null; }
  finally { clearTimeout(timer); }
}

// Internal Bot service. Supply only the owner's memory handle. `source` labels a
// rollout already authorized by the caller; never construct record() from task or CI success.
export function createMetricsJournal({ memory, metrics, now = Date.now, maxRequests = 6, maxRuntimeMs = 8_000, minTickMs = 60_000 } = {}) {
  const store = memory.decisionLaunches;
  let pending;
  let lastTick = -Infinity;

  function record({ project, decisionId, launchId, source, launchedAt, feature = null } = {}) {
    const time = timestamp(launchedAt);
    decisionId = decisionNumber(decisionId);
    if (!projectSlug(project) || !validDecision(decisionId) || !launchReference(launchId) || !SOURCES.has(source) ||
      !Number.isSafeInteger(time) || time < 0 || time > now() || time > MAX_LAUNCH_TIME ||
      (feature !== null && !validFeature(feature))) return { ok: false, code: 'invalid-launch' };
    return store.record({ project, decisionId, launchId, source, launchedAt: time, feature: feature?.trim() || null }, samplesFor(time));
  }

  function list({ project, decisionId, visible, limit = 20, offset = 0 } = {}) {
    if (project !== undefined && !projectSlug(project)) return [];
    if (decisionId !== undefined) {
      decisionId = decisionNumber(decisionId);
      if (!validDecision(decisionId)) return [];
    }
    let projects;
    if (project !== undefined) {
      if (!canReadDecisionLaunches(visible, project)) return [];
    } else if (visible?.owner !== true) {
      if (visible?.leader !== true || typeof visible.allowsProject !== 'function') return [];
      projects = store.projects().filter(p => canReadDecisionLaunches(visible, p));
      if (!projects.length) return [];
    }
    if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(offset) || offset < 0) return [];
    return store.read({ project, projects, decisionId, limit: Math.min(limit, 100), offset }).map(({ launchedAt, samples, ...launch }) => ({
      ...launch, launchedAt: iso(launchedAt), basis: BASIS, caveat: CAVEAT,
      windows: Object.fromEntries(Object.entries(samples).map(([name, sides]) => [name, windowComparison(sides)])),
    }));
  }

  async function process(at) {
    const summary = { requests: 0, captured: 0, retried: 0, expired: 0 };
    const deadline = performance.now() + maxRuntimeMs;
    // Nearby launches, both baseline windows, and coincident funnel/period seeks can share a snapshot.
    const snapshots = new Map();
    for (const row of store.due(at, BATCH_SIZE)) {
      if (performance.now() >= deadline) break;
      if (now() >= row.expiresAt) {
        if (store.settle(row, { status: 'expired', nextAt: row.expiresAt })) summary.expired++;
        continue;
      }
      if (!snapshots.has(row.requestAt)) {
        if (typeof metrics?.at !== 'function') continue;
        if (summary.requests >= maxRequests) break;
        summary.requests++;
        snapshots.set(row.requestAt, await readBeforeDeadline(metrics, iso(row.requestAt), Math.max(0, deadline - performance.now())));
      }
      const completed = now();
      const result = extractSample(snapshots.get(row.requestAt), row);
      if (completed >= row.expiresAt) {
        if (store.settle(row, { status: 'expired', nextAt: row.expiresAt })) summary.expired++;
      } else if (result) {
        if (store.settle(row, { ...result, status: 'captured', nextAt: completed })) summary.captured++;
      } else {
        const delay = Math.min(RETRY_MAX, RETRY_START * 2 ** Math.min(row.attempts, 8));
        if (store.settle(row, { status: 'pending', nextAt: Math.min(row.expiresAt, completed + delay) })) summary.retried++;
      }
    }
    return summary;
  }

  function tick() {
    if (pending) return pending;
    const at = now();
    if (at - lastTick < minTickMs) return Promise.resolve({ requests: 0, captured: 0, retried: 0, expired: 0 });
    lastTick = at;
    pending = process(at).finally(() => { pending = null; });
    return pending;
  }

  return { record, tick, list, firstOwnerLaunch: project => store.firstOwnerLaunch(project) };
}
