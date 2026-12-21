import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';

export const HOUR = 60 * 60_000;
export const DAY = 24 * HOUR;
export const RETENTION_LAG = Object.freeze({ d1: 2 * DAY, d7: 8 * DAY });
const MAX_BYTES = 512 * 1024;
const MAX_PROJECTS = 100;
export const validMetricSlug = value => typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,62}$/.test(value);
const utc = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const count = value => Number.isSafeInteger(value) && value >= 0;
const amount = value => typeof value === 'string' && /^\d{1,32}(?:\.\d{1,18})?$/.test(value);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const check = ok => { if (!ok) throw new Error('Invalid Core metrics data'); };
const countFields = ['newPlayers', 'firstDeposits', 'deposits', 'repeatDeposits', 'payouts', 'referrals'];
const amountFields = ['firstDepositAmount', 'depositAmount', 'repeatDepositAmount', 'payoutAmount', 'reinvestAmount'];

function fields(data, keys, valid) {
  check(object(data));
  return Object.fromEntries(keys.map(key => {
    const value = data[key];
    check(value === null || valid(value));
    return [key, value];
  }));
}

function retentionCohorts(raw, window) {
  return Object.fromEntries(Object.entries(RETENTION_LAG).map(([key, lag]) => {
    const row = raw?.[key];
    if (row === null) return [key, null];
    const sample = fields(row, ['eligible', 'returned'], count);
    check(sample.eligible !== null && sample.returned !== null && sample.returned <= sample.eligible);
    const percent = sample.eligible ? Math.round(sample.returned / sample.eligible * 10_000) / 100 : null;
    if (!window) return [key, { ...sample, percent }];
    const { from, toExclusive } = row;
    check(utc(from) && utc(toExclusive) && Date.parse(from) === window.end - window.duration - lag && Date.parse(toExclusive) === window.end - lag);
    return [key, { from, toExclusive, ...sample, percent }];
  }));
}

function period(raw, end, duration) {
  const counts = fields(raw, countFields, count);
  const amounts = fields(raw, amountFields, amount);
  const { from, toExclusive } = raw;
  check(utc(from) && utc(toExclusive) && Date.parse(from) === end - duration && Date.parse(toExclusive) === end);
  let funnel = null;
  if (raw.funnel !== null) {
    const sample = fields(raw.funnel, ['visits', 'signups', 'eligibleSignups', 'firstDeposits'], count);
    const { from, toExclusive } = raw.funnel;
    check(utc(from) && utc(toExclusive) && Date.parse(from) === end - duration - DAY && Date.parse(toExclusive) === end - DAY);
    check(sample.signups === sample.eligibleSignups && (sample.firstDeposits === null || sample.firstDeposits <= sample.eligibleSignups));
    funnel = { from, toExclusive, ...sample };
  }
  const retention = raw.retention === null ? null : retentionCohorts(raw.retention);
  // Older Core releases can still supply financial metrics, but cannot claim matured retention.
  const matureRetention = raw.matureRetention === undefined ? { d1: null, d7: null } : retentionCohorts(raw.matureRetention, { end, duration });
  return { from, toExclusive, ...counts, ...amounts, funnel, retention, matureRetention };
}

function parseSnapshot(raw, asOf, now) {
  // An older endpoint may include QA and team balances. Never publish or archive it.
  check(raw?.audience === 'real-players-v1');
  check(utc(raw?.asOf) && (!asOf || raw.asOf === asOf) && Date.parse(raw.asOf) <= now + 60_000);
  check(Array.isArray(raw.projects) && raw.projects.length <= MAX_PROJECTS);
  const seen = new Set();
  const projects = raw.projects.map(row => {
    check(validMetricSlug(row?.slug) && !seen.has(row.slug));
    check(typeof row.currency === 'string' && /^[A-Z0-9]{2,12}$/.test(row.currency));
    seen.add(row.slug);
    const { slug, currency, phase, launchedAt, lastDepositAt } = row;
    if (phase === 'prelaunch') {
      check(row.deposits === 0 && row.depositAmount === '0.000000000000');
      // Do not forward stand windows, balances, or account-level fields, even if supplied.
      return { slug, currency, phase, deposits: 0, depositAmount: row.depositAmount };
    }
    check(phase === 'live' && utc(launchedAt) && launchedAt <= raw.asOf);
    check(lastDepositAt === null || (utc(lastDepositAt) && lastDepositAt >= launchedAt && lastDepositAt <= raw.asOf));
    const end = Date.parse(raw.asOf);
    return { slug, currency, phase, launchedAt, lastDepositAt, day: period(row.day, end, DAY), previousDay: period(row.previousDay, end - DAY, DAY),
      week: period(row.week, end, 7 * DAY), previousWeek: period(row.previousWeek, end - 7 * DAY, 7 * DAY) };
  });
  return { audience: raw.audience, asOf: raw.asOf, projects };
}

async function boundedJSON(response) {
  if (!response.body || Number(response.headers.get('content-length')) > MAX_BYTES) {
    void response.body?.cancel().catch(() => {});
    check(false);
  }
  const reader = response.body.getReader(), chunks = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_BYTES) { void reader.cancel().catch(() => {}); check(false); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

// Only the bot service constructs a client. No tool arguments select the host,
// headers, or path. Do not propagate upstream bodies, URLs, or exceptions.
export function createCoreMetrics({ url, tokenFile, fetchImpl = fetch, readToken = readFileSync, now = Date.now,
  timeoutMs = 6500, cacheMs = 60_000, failureMs = 30_000, staleMs = 10 * 60_000 } = {}) {
  if (!url && !tokenFile) return null;
  let endpoint;
  try {
    const source = new URL(url);
    check((source.protocol === 'https:' || (source.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(source.hostname))) &&
      !source.username && !source.password && !source.search && !source.hash && source.pathname === '/' && typeof tokenFile === 'string' && isAbsolute(tokenFile));
    endpoint = new URL('/api/metrics/orbit', source);
  } catch { return { refresh: async () => ({ status: 'misconfigured' }), cached: () => ({ status: 'misconfigured' }), at: async () => null }; }
  let latest, refreshedAt = -Infinity, nextAttempt = -Infinity, pending, activeRequest;

  async function load(asOf) {
    try {
      const token = readToken(tokenFile, 'utf8').replace(/\r?\n$/, '');
      check(/^[A-Za-z0-9._~+/-]{32,256}={0,2}$/.test(token));
      const target = new URL(endpoint);
      if (asOf) target.searchParams.set('asOf', asOf);
      const result = await fetchImpl(target, {
        method: 'GET', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
        headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      });
      if (!result.ok) { void result.body?.cancel().catch(() => {}); return null; }
      const snapshot = parseSnapshot(await boundedJSON(result), asOf, now());
      check(!JSON.stringify(snapshot).includes(token));
      return asOf || now() - Date.parse(snapshot.asOf) <= staleMs ? snapshot : null;
    } catch { return null; }
  }
  // Core admits one aggregate report at a time. The monitor and journal can
  // wake on the same tick; serialize their reads rather than causing one to 503.
  async function serializedLoad(asOf) {
    while (activeRequest) await activeRequest;
    activeRequest = load(asOf);
    try { return await activeRequest; }
    finally { activeRequest = null; }
  }
  function cached() {
    if (!latest || now() - Date.parse(latest.asOf) > staleMs) return { status: 'unavailable' };
    return { status: now() - refreshedAt < cacheMs && now() - Date.parse(latest.asOf) <= cacheMs + 60_000 ? 'fresh' : 'stale', snapshot: latest };
  }
  async function refresh() {
    if (pending) return pending;
    if (now() < nextAttempt) return cached();
    pending = (async () => {
      const snapshot = await serializedLoad();
      const completed = now();
      nextAttempt = completed + (snapshot ? cacheMs : failureMs);
      if (snapshot) { latest = snapshot; refreshedAt = completed; }
      return cached();
    })();
    try { return await pending; }
    finally { pending = null; }
  }
  return { refresh, cached, at: asOf => utc(asOf) && Date.parse(asOf) <= now() ? serializedLoad(asOf) : Promise.resolve(null) };
}

// Use exact decimal arithmetic for amounts (including samples past Number.MAX_SAFE_INTEGER).
function decimal(value) {
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole + fraction.padEnd(18, '0'));
}
function displayDecimal(value) {
  const negative = value < 0n;
  const digits = (negative ? -value : value).toString().padStart(19, '0');
  const fraction = digits.slice(-18).replace(/0+$/, '');
  return `${negative ? '-' : ''}${digits.slice(0, -18)}${fraction ? '.' + fraction : ''}`;
}
const deltaAmount = (value, previous) => value === null || previous === null ? null : displayDecimal(decimal(value) - decimal(previous));
const rate = (hits, total) => hits != null && total > 0 && hits <= total ? hits / total : null;
const difference = (value, previous) => value === null || previous === null ? null : value - previous;
export const conversion = period => rate(period.funnel?.firstDeposits, period.funnel?.eligibleSignups);
const points = (value, previous) => value === null || previous === null ? null : Math.round((value - previous) * 10_000) / 100;

export function metricDelta(value, previous, { matureRetention = false } = {}) {
  const cohorts = matureRetention ? 'matureRetention' : 'retention';
  const diff = (keys, fn) => Object.fromEntries(keys.map(k => [k, fn(value[k], previous[k])]));
  const d = key => points(rate(value[cohorts]?.[key]?.returned, value[cohorts]?.[key]?.eligible),
    rate(previous[cohorts]?.[key]?.returned, previous[cohorts]?.[key]?.eligible));
  return { ...diff(countFields, difference), ...diff(amountFields, deltaAmount), conversionPp: points(conversion(value), conversion(previous)), d1Pp: d('d1'), d7Pp: d('d7') };
}

export function metricsAnomalies(row, asOf, inactiveHours, launchAt) {
  // Only an owner-confirmed launch can open a project's alert channel. A
  // deployment, another project's launch or a pre-launch snapshot cannot.
  const end = Date.parse(asOf);
  if (!Number.isSafeInteger(launchAt) || launchAt < 0 || !(end >= launchAt)) return [];
  if (row.phase !== 'live' || !utc(row.launchedAt)) return [];
  launchAt = Math.max(launchAt, Date.parse(row.launchedAt));
  if (launchAt > end) return [];
  const { day, previousDay } = row;
  const signals = [];
  const elapsed = (end - Math.max(launchAt, row.lastDepositAt ? Date.parse(row.lastDepositAt) : launchAt)) / HOUR;
  if (elapsed >= inactiveHours) signals.push({ kind: 'deposit_inactivity', hours: Math.floor(elapsed) });
  const current = conversion(day), prior = conversion(previousDay);
  // Never compare a live cohort to a pre-launch baseline.
  if (Date.parse(previousDay.funnel?.from) >= launchAt && day.funnel?.eligibleSignups >= 20 && previousDay.funnel?.eligibleSignups >= 20 && current !== null && prior !== null && prior > 0 && current <= prior * 0.6 && prior - current >= 0.05) {
    signals.push({ kind: 'conversion_drop', percentagePoints: points(current, prior) });
  }
  if (Date.parse(previousDay.from) >= launchAt && [day.payoutAmount, day.depositAmount, previousDay.payoutAmount, previousDay.depositAmount].every(amount)) {
    const previousIn = decimal(previousDay.depositAmount);
    const previousOut = decimal(previousDay.payoutAmount) - previousIn;
    const netOut = decimal(day.payoutAmount) - decimal(day.depositAmount);
    if (previousIn > 0n && netOut > 0n && (netOut - (previousOut > 0n ? previousOut : 0n)) * 2n >= previousIn) {
      signals.push({ kind: 'net_outflow', amount: displayDecimal(netOut), currency: row.currency });
    }
  }
  return signals.map(signal => ({ project: row.slug, ...signal }));
}
