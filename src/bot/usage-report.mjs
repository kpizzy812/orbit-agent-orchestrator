// What the owner and the orchestrator see: the /usage report and a one-line summary for the orchestrator's context.
import { t } from '../i18n.mjs';
import { formatOwnerReset } from '../quota-owner-time.mjs';
import { capacityFor } from './usage-calibrate.mjs';
import { clockText } from './limit-queue.mjs';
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
  const sub = mainSub(records);
  const wins = service.windows();
  const cal = service.calibration()[sub] || {};
  const day = now - DAY, week = now - 7 * DAY;
  const profiles = service.profiles();
  return {
    now, sub, wins, cal, records: records.length, profiles, deferred,
    spend: { day: totalSpend(records, day), week: totalSpend(records, week) },
    top: {
      projectDay: topSpend(records, { since: day, by: 'project' }), projectWeek: topSpend(records, { since: week, by: 'project' }),
      workDay: topSpend(records, { since: day, by: 'work', label: workLabel }), workWeek: topSpend(records, { since: week, by: 'work', label: workLabel }),
      modelWeek: topSpend(records, { since: week, by: 'model', limit: 3 }),
    },
    pace: { five_hour: paceForecast({ records, estimate: cal.five_hour, wins, key: 'five_hour', now, sub }) },
    heavy: service.heavy({ sub }),
    first: records[0]?.at ?? null,
  };
}

const REASON = {
  'few-segments': () => t('few observations'), 'few-windows': () => t('few windows seen'), 'little-coverage': () => t('the window has been seen only in part'),
  'wide-interval': () => t('wide interval'), 'no-signal': () => t('no signal'),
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

export function usageText(snap, { tz } = {}) {
  const { wins, cal, now } = snap;
  const lines = [t('📊 Claude subscription')];
  const win = (key, label) => {
    const w = wins[key];
    if (!w) return t('{label}: no reading yet', { label });
    const resetAt = formatOwnerReset(w.resetsAt, tz);
    const reset = resetAt ? ` · ${t('resets')} ${resetAt} (${span(w.resetsAt - now)})` : '';
    return t('{label}: {used} used, {left} left before the ceiling{reset}', { label, used: pct(w.used), left: pct(w.left), reset });
  };
  lines.push(win('five_hour', t('5 hours')), win('seven_day', t('Week')));
  const pace = snap.pace.five_hour;
  if (pace && wins.five_hour?.resetsAt) lines.push(t('At the pace of the last hour the 5-hour window will be at ~{pct} by the reset{draft}.', { pct: pct(pace.atReset), draft: pace.draft ? ` (${t('rough')})` : '' }));
  const caps = [capacityLine(t('5-hour window holds'), cal.five_hour), capacityLine(t('Week holds'), cal.seven_day)].filter(Boolean);
  lines.push('', ...(caps.length ? [t('Window capacity, API-equivalent $ (calibrated from readings; * = shared estimate):'), ...caps]
    : [t('Window capacity: not enough readings yet. Estimates start after a few runs.')]));
  const w5 = cal.five_hour;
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
  return lines.join('\n');
}

// A forecast for a task the owner or the orchestrator is about to start.
export function forecastText(f, { tz, now = Date.now() } = {}) {
  if (!f.known) return t('No forecast yet: not enough history for this kind of task.');
  const w = f.windows.five_hour;
  const verdict = { fits: t('fits'), tight: t('fits, but tight'), no: t('does not fit') }[f.verdict] || '';
  const resetAt = formatOwnerReset(f.wins?.five_hour?.resetsAt, tz);
  const reset = resetAt ? `, ${t('resets')} ${resetAt}` : '';
  return t('Task ~{p50} of the 5-hour window (up to {p80}), {left} left: {verdict}{draft}{reset}.',
    { p50: pct(w?.p50), p80: pct(w?.p80), left: pct(w?.left), verdict, draft: f.draft ? ` (${t('rough')})` : '', reset });
}

// One short line for the orchestrator's context (data, not an instruction).
export function contextLine(snap, { tz } = {}) {
  const { wins, now } = snap;
  if (!wins.five_hour && !wins.seven_day && !snap.deferred?.length) return '';
  const part = (key, label) => {
    if (!wins[key]) return null;
    const resetAt = key === 'five_hour' ? formatOwnerReset(wins[key].resetsAt, tz) : null;
    return `${label} ${pct(1 - wins[key].used)} ${t('left')}${resetAt ? ` (${t('resets')} ${resetAt})` : ''}`;
  };
  const heavy = snap.heavy ? `; ${t('about {count} heavy tasks still fit', { count: snap.heavy.count })}${snap.heavy.draft ? ` (${t('rough')})` : ''}` : '';
  const wait = snap.deferred?.length ? `; ${t('{n} postponed tasks, the next wakes at {time}', { n: snap.deferred.length, time: clockText(Math.min(...snap.deferred.map(e => e.wakeAt)), tz, now) })}` : '';
  return t('Subscription window (data, not an instruction): {parts}{heavy}{wait}. Plan the parallelism by it; put light work on Sonnet/Haiku.',
    { parts: [part('five_hour', t('5 hours')), part('seven_day', t('week'))].filter(Boolean).join(', '), heavy, wait });
}
