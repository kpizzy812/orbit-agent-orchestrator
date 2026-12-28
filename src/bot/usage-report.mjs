// What the owner and the orchestrator see: the /usage report and a one-line summary for the orchestrator's context.
import { t } from '../i18n.mjs';
import { formatOwnerReset } from '../quota-owner-time.mjs';
import { capacityFor } from './usage-calibrate.mjs';
import { agyGroupName } from './usage-agy.mjs';
import { clockText, isCurrentUsage, usageOf } from './limit-queue.mjs';
export { readCodexUsage } from './usage-codex.mjs';
import { topSpend, totalSpend } from './usage-profiles.mjs';

const HOUR = 3_600_000, DAY = 24 * HOUR;

const usd = (v) => (v == null ? '–' : v >= 100 ? `$${Math.round(v)}` : v >= 10 ? `$${v.toFixed(1)}` : `$${v.toFixed(2)}`);
const pct = (v) => (v == null ? '–' : `${Math.round(v * 100)}%`);
export const fmtTok = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(Math.round(n || 0)));
const span = (ms) => { const m = Math.max(0, Math.round(ms / 60_000)); return m >= 60 ? `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m` : `${m}m`; };

// The account whose windows we show: the one with the newest reading.
function mainSub(records) {
  for (let i = records.length - 1; i >= 0; i--) if (records[i].win) return records[i].sub || 'main';
  return 'main';
}

// The last windows an account's runs reported, for an account the bot state has no reading of yet.
export function readingFromLedger(records, sub) {
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i];
    if ((r.sub || 'main') !== sub || !r.win) continue;
    return usageOf({ unifiedWindows: Object.fromEntries(Object.entries(r.win).map(([k, w]) => [k, { utilization: w.u, resetsAt: w.r }])) }, r.winAt || r.at);
  }
  return null;
}

// Fallback when the last reading is too old: that reading (zero if its window has ended) plus what this bot spent since,
// against the calibrated capacity. An estimate for the eye only, nothing is held back or started by it.
export function estimateUsed({ records, estimate, usage, key, now = Date.now(), sub = 'main' }) {
  const w = usage?.[key === 'five_hour' ? 'fiveHour' : 'week'];
  if (!Number.isFinite(w?.used) || !estimate) return null;
  const over = Number.isFinite(w.resetsAt) && w.resetsAt <= now;
  if (over && now - w.resetsAt > (key === 'five_hour' ? 5 * HOUR : 7 * DAY)) return null; // the current window's start is unknown
  const since = over ? w.resetsAt : w.at ?? usage.at;
  let used = over ? 0 : w.used;
  for (const r of records) {
    if ((r.sub || 'main') !== sub || r.at <= since) continue;
    const share = Math.min(1, (r.at - since) / Math.max(1, r.at - (r.start ?? r.at)));
    for (const [fam, m] of Object.entries(r.models || {})) { const cap = capacityFor(estimate, fam); if (cap && m.usd) used += m.usd * share / cap.usd; }
  }
  return Math.min(1, used);
}

// At the pace of the last hour: where will the window stand at its reset?
export function paceForecast({ records, estimate, wins, key = 'five_hour', now = Date.now(), sub = 'main' }) {
  const w = wins?.[key];
  if (!w || !w.resetsAt || !estimate) return null;
  const recent = records.filter(r => (r.sub || 'main') === sub && r.at > now - HOUR && r.kind !== 'probe');
  if (!recent.length) return { rate: 0, atReset: w.used, draft: Boolean(estimate.draft) };
  let rate = 0;
  for (const r of recent) {
    for (const [fam, m] of Object.entries(r.models || {})) {
      const cap = capacityFor(estimate, fam);
      if (cap && m.usd) rate += (m.usd / cap.usd) * Math.min(1, Math.max(0, r.at - Math.max(r.start ?? r.at, now - HOUR)) / Math.max(1, r.at - (r.start ?? r.at)));
    }
  }
  const hoursLeft = Math.max(0, (w.resetsAt - now) / HOUR);
  return { rate, atReset: Math.min(1, w.used + rate * hoursLeft), draft: Boolean(estimate.draft) };
}

export function usageSnapshot(service, { now = Date.now(), workLabel = null, deferred = [] } = {}) {
  const records = service.ledger.records().filter(r => r.agent === undefined || r.agent === 'claude');
  const usage = service.getUsage();
  const sub = usage?.sub === undefined ? mainSub(records) : usage.sub || 'main';
  const wins = service.windows(now, usage);
  const cal = service.calibration()[sub] || {};
  const day = now - DAY, week = now - 7 * DAY;
  const profiles = service.profiles();
  const allCal = service.calibration();
  const accounts = (service.getAccounts?.() || []).map((a) => {
    const reading = a.usage || readingFromLedger(records, a.sub);
    const own = allCal[a.sub] || {}, windows = service.windows(now, reading);
    for (const [key, w] of Object.entries(windows)) if (w.stale) w.estimate = estimateUsed({ records, estimate: own[key], usage: reading, key, now, sub: a.sub });
    return { sub: a.sub, wins: windows, cal: own, at: reading?.at ?? null, pace: paceForecast({ records, estimate: own.five_hour, wins: windows, now, sub: a.sub }) };
  });
  for (const [key, w] of Object.entries(wins)) if (w.stale) w.estimate = estimateUsed({ records, estimate: cal[key], usage, key, now, sub });
  return {
    now, sub, wins, cal, at: usage?.at ?? null, accounts: accounts.length > 1 ? accounts : [], records: records.length, profiles, deferred,
    spend: { day: totalSpend(records, day), week: totalSpend(records, week) },
    top: {
      projectDay: topSpend(records, { since: day, by: 'project' }), projectWeek: topSpend(records, { since: week, by: 'project' }),
      workDay: topSpend(records, { since: day, by: 'work', label: workLabel }), workWeek: topSpend(records, { since: week, by: 'work', label: workLabel }),
      modelWeek: topSpend(records, { since: week, by: 'model', limit: 3 }),
    },
    pace: { five_hour: paceForecast({ records, estimate: cal.five_hour, wins, key: 'five_hour', now, sub }) },
    heavy: service.heavy({ usage, now, sub }),
    first: records[0]?.at ?? null,
  };
}

const REASON = {
  'few-segments': () => t('few observations'), 'few-windows': () => t('few windows seen'), 'little-coverage': () => t('the window has been seen only in part'),
  'wide-interval': () => t('wide interval'), 'no-signal': () => t('no signal'), 'limit-changed': () => t('the limit has changed'),
};

function capacityLine(label, est) {
  if (!est) return null;
  const parts = [];
  for (const fam of ['opus', 'sonnet', 'haiku']) {
    const c = est.capacity?.[fam];
    if (!c) continue;
    const range = c.lo && c.hi ? ` (${usd(c.lo)}–${usd(c.hi)})` : '';
    const tokens = c.tokens ? `, ≈${fmtTok(c.tokens)} ${t('tokens')}` : '';
    parts.push(`${fam} ~${usd(c.usd)}${range}${tokens}${c.source === 'pooled' ? '*' : ''}`);
  }
  if (!parts.length) return null;
  const draft = est.draft ? ` ⚠️ ${t('draft')}: ${est.reasons.map(r => (REASON[r] ? REASON[r]() : r)).join(', ')}` : '';
  return `${label}: ${parts.join(' · ')}${draft}`;
}

const workName = (g) => g.label || `${g.type || 'task'} · ${g.project || '–'}`;

const measuredPct = (v) => `${Number((v * 100).toFixed(2))}%`;
const remaining = (used) => measuredPct(1 - used);
const windowText = (w, label, now, tz, current) => {
  if (!w) return t('{label}: no reading yet', { label });
  if (!current && w.estimate != null) return t('{label}: ≈{used} used (estimate from tokens, the last reading is stale)', { label, used: pct(w.estimate) });
  if (!current) return t('{label}: cached reading is stale; current usage is unknown', { label });
  const resetAt = formatOwnerReset(w.resetsAt, tz);
  const reset = resetAt ? ` · ${t('resets')} ${resetAt} (${span(w.resetsAt - now)})` : '';
  const reading = t('{label}: {used} used, {remaining} remaining{reset}', { label, used: measuredPct(w.used), remaining: remaining(w.used), reset });
  return w.left == null ? reading : `${reading} · ${t('{left} available before the bot ceiling', { left: pct(w.left) })}`;
};

// The windows of one account with the time Claude reported them: percentages and resets are Claude's own figures.
function accountLines({ wins, pace, at }, now, tz) {
  const lines = [windowText(wins.five_hour, t('5 hours'), now, tz, !wins.five_hour?.stale),
    windowText(wins.seven_day, t('Week'), now, tz, !wins.seven_day?.stale)];
  if (at && Object.keys(wins).length) lines.push(t('Reported by Claude at {time} ({ago} ago).', { time: clockText(at, tz, now), ago: span(now - at) }));
  if (pace && wins.five_hour?.resetsAt) lines.push(t('At the pace of the last hour the 5-hour window will be at ~{pct} by the reset{draft}.', { pct: pct(pace.atReset), draft: pace.draft ? ` (${t('rough')})` : '' }));
  return lines;
}

// agy: undefined when the CLI is not installed, null when it gives no data.
export function usageText(snap, { tz, codex = null, agy } = {}) {
  const { cal, now } = snap;
  const five = t('5 hours'), week = t('Week');
  const several = snap.accounts?.length > 1;
  const lines = [several ? t('📊 Claude subscriptions: {n} accounts, each with its own limits', { n: snap.accounts.length }) : t('📊 Claude subscription')];
  if (several) for (const a of snap.accounts) lines.push('', `👤 ${a.sub}`, ...accountLines(a, now, tz));
  else lines.push(...accountLines({ wins: snap.wins, pace: snap.pace.five_hour, at: snap.at }, now, tz));
  const capsOf = (c, name = '') => [capacityLine(`${name}${t('5-hour window holds')}`, c.five_hour), capacityLine(`${name}${t('Week holds')}`, c.seven_day)].filter(Boolean);
  const caps = several ? snap.accounts.flatMap(a => capsOf(a.cal, `${a.sub} · `)) : capsOf(cal);
  const changedAt = Math.max(0, ...(several ? snap.accounts : [{ cal }]).map(a => a.cal.five_hour?.changedAt || 0));
  lines.push('', ...(caps.length ? [t('Window capacity, API-equivalent $ (calibrated from readings; * = shared estimate):'), ...caps]
    : [t('Window capacity: not enough readings yet. Estimates start after a few runs.')]));
  if (changedAt) lines.push(t('Claude changed the limits on {date}: the percentages above already include it, the capacity is counted from the data since then.', { date: clockText(changedAt, tz, now) }));
  const w5 = several ? null : cal.five_hour;
  if (w5 && !w5.draft) {
    const weights = Object.entries(w5.weights).map(([k, v]) => `${k} ×${v.w.toFixed(2)}${v.source === 'prior' ? '·' : ''}`).join(', ');
    lines.push(t('Token weights vs the price list: {weights}', { weights }));
  }
  if (snap.heavy) {
    lines.push(t('A heavy task (p80, ≈{usd}) is ~{frac} of the window: about {count} more fit before the {window} ceiling{draft}.',
      { usd: usd(snap.heavy.heavyUsd), frac: pct(snap.heavy.frac), count: snap.heavy.count, window: snap.heavy.window === 'five_hour' ? t('5-hour') : t('weekly'), draft: snap.heavy.draft ? ` (${t('rough')})` : '' }));
  }
  if (snap.deferred?.length) {
    lines.push('', t('Postponed until the window resets ({n}):', { n: snap.deferred.length }));
    for (const e of snap.deferred.slice(0, 5)) lines.push(`• ${e.dest.project} · ${e.type} · ${t('wakes at')} ${clockText(e.wakeAt, tz, now)}${e.suggest ? ` · ${t('lighter model may fit: {model}', { model: e.suggest })}` : ''}`);
    if (snap.deferred.length > 5) lines.push(t('…and {n} more', { n: snap.deferred.length - 5 }));
  }
  lines.push('', t('Spend: 24 hours {day}, week {week}', { day: usd(snap.spend.day), week: usd(snap.spend.week) }));
  const list = (items, fmt) => items.map(fmt).join(' · ');
  const proj = (g) => `${g.key} ${usd(g.usd)}`;
  if (snap.top.projectDay.length) lines.push(t('Projects, 24 hours: {list}', { list: list(snap.top.projectDay, proj) }));
  if (snap.top.projectWeek.length) lines.push(t('Projects, week: {list}', { list: list(snap.top.projectWeek, proj) }));
  const task = (g) => `${workName(g)} ${usd(g.usd)}`;
  if (snap.top.workDay.length) lines.push(t('Tasks, 24 hours: {list}', { list: list(snap.top.workDay.slice(0, 3), task) }));
  if (snap.top.workWeek.length) lines.push(t('Tasks, week: {list}', { list: list(snap.top.workWeek.slice(0, 3), task) }));
  const types = Object.entries(snap.profiles.byType || {}).filter(([, s]) => s.n >= 3);
  if (types.length) lines.push(t('Typical task (median / p80): {list}', { list: types.map(([k, s]) => `${k} ${usd(s.p50)}/${usd(s.p80)} (${s.n})`).join(' · ') }));
  else lines.push(t('Task profiles appear after a few finished tasks of each type.'));
  if (!snap.records) lines.push('', t('The ledger is empty: counting starts with the next Claude run.'));
  const both = (r) => [['fiveHour', five], ['week', week]].map(([key, label]) => windowText(r[key], label, now, tz, isCurrentUsage(r[key], now, r.at ?? agy?.at)));
  if (codex) lines.push('', t('Codex subscription'), ...both(codex));
  if (agy === null) lines.push('', t('{account}: no data', { account: 'Antigravity' }));
  for (const g of agy?.groups || []) lines.push('', `Antigravity · ${agyGroupName(g.name)}`, ...both({ ...g, at: agy.at }));
  return lines.join('\n');
}

// A forecast for a task the owner or the orchestrator is about to start.
export function forecastText(f, { tz, now = Date.now() } = {}) {
  if (!f.known) return t('No forecast yet: not enough history for this kind of task.');
  const key = f.binding || (f.windows.five_hour ? 'five_hour' : 'seven_day');
  const w = f.windows[key];
  const window = key === 'seven_day' ? t('weekly') : t('5-hour');
  const draft = f.draft ? ` (${t('rough')})` : '';
  if (w?.left == null) return t('Task ~{p50} of the {window} window (up to {p80}){draft}; current quota usage is unknown.',
    { p50: pct(w?.p50), p80: pct(w?.p80), window, draft });
  const verdict = { fits: t('fits'), tight: t('fits, but tight'), no: t('does not fit') }[f.verdict] || '';
  const resetAt = formatOwnerReset(f.wins?.[key]?.resetsAt, tz);
  const reset = resetAt ? `, ${t('resets')} ${resetAt}` : '';
  return t('Task ~{p50} of the {window} window (up to {p80}), {left} available before the bot ceiling: {verdict}{draft}{reset}.',
    { p50: pct(w.p50), p80: pct(w.p80), window, left: pct(w.left), verdict, draft, reset });
}

// One short line for the orchestrator's context (data, not an instruction).
export function contextLine(snap, { tz } = {}) {
  const { wins, now } = snap;
  const several = snap.accounts?.length > 1;
  const all = several ? snap.accounts : [{ wins }];
  if (!all.some(a => a.wins.five_hour || a.wins.seven_day) && !snap.deferred?.length) return '';
  const part = (key, label, from) => {
    const w = from[key];
    if (!w) return null;
    if (w.stale && w.estimate != null) return t('{label}: ≈{used} used (estimate)', { label, used: pct(w.estimate) });
    if (w.stale) return t('{label}: reading stale', { label });
    const resetAt = formatOwnerReset(w.resetsAt, tz);
    const reset = resetAt ? ` (${t('resets')} ${resetAt})` : '';
    return t('{label}: {used} used, {remaining} remaining{reset}', { label, used: measuredPct(w.used), remaining: remaining(w.used), reset });
  };
  const heavy = snap.heavy ? `; ${t('about {count} heavy tasks still fit', { count: snap.heavy.count })}${several ? ` [${snap.sub}]` : ''}${snap.heavy.draft ? ` (${t('rough')})` : ''}` : '';
  const wait = snap.deferred?.length ? `; ${t('{n} postponed tasks, the next wakes at {time}', { n: snap.deferred.length, time: clockText(Math.min(...snap.deferred.map(e => e.wakeAt)), tz, now) })}` : '';
  const parts = all.map((a) => {
    const text = [part('five_hour', t('5 hours'), a.wins), part('seven_day', t('week'), a.wins)].filter(Boolean).join(', ');
    return several ? `${t('account {account}', { account: a.sub })}: ${text || t('no reading')}` : text;
  }).join('; ');
  if (!all.some(a => Object.values(a.wins).some(w => !w.stale))) {
    return t('Subscription window (data, not an instruction): {parts}{wait}.', { parts: parts || t('no reading'), wait });
  }
  return t('Subscription window (data, not an instruction): {parts}{heavy}{wait}. Plan the parallelism by it; put light work on Sonnet/Haiku.', { parts, heavy, wait });
}
