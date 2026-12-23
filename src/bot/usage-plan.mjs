// Forecast and planner: "this task is ~X% of the 5-hour window, Y% is left, fits / does not fit", and a greedy wave
// planner on top: run what fits, offer a lighter model for what does not, defer the rest to the reset.
//
// Inputs are what the other usage modules produce: the windows the CLI reported (limit-queue usage: { fiveHour, week }
// with `used` 0..1 and `resetsAt` in ms), the calibrated capacities (usage-calibrate) and the cost profiles
// (usage-profiles). Nothing here guesses: with no profile or no capacity a forecast is `unknown` and never blocks anything.
import { calibrate, capacityFor } from './usage-calibrate.mjs';
import { buildProfiles, profileFor } from './usage-profiles.mjs';
import { FAMILIES } from './usage-ledger.mjs';
import { isCurrentUsage } from './limit-queue.mjs';

const MIN = 60_000, HOUR = 3_600_000, DAY = 24 * HOUR;

export const PLAN_DEFAULTS = Object.freeze({
  maxUtil: 0.9,           // same ceilings as the limit queue: no new work on the last percents of a window
  maxUtilWeek: 0.97,
  slackMs: 90_000,        // after the announced reset
  longDeferMs: DAY,       // a deferral longer than this is shown to the owner instead of being silent
  profileDays: 30,
});

const WINDOWS = [['five_hour', 'fiveHour', 'maxUtil'], ['seven_day', 'week', 'maxUtilWeek']];
// models a heavier task may be offered instead of, from the heaviest down
const LIGHTER = { opus: ['sonnet', 'haiku'], sonnet: ['haiku'], haiku: [], other: ['sonnet', 'haiku'] };
// Haiku only for what is cheap by nature; audits and features keep at least Sonnet.
const HAIKU_OK = new Set(['other', 'docs', 'test']);

// ---- the windows as they are now ----------------------------------------------------------------------------------

// `left` is what may still be spent before the ceiling, if we have a current reading.
export function windowsNow(usage, now = Date.now(), opts = PLAN_DEFAULTS) {
  const out = {};
  for (const [key, field, ceiling] of WINDOWS) {
    const w = usage?.[field];
    if (!Number.isFinite(w?.used)) continue;
    const current = isCurrentUsage(w, now, w.at ?? usage.at);
    out[key] = { used: current ? w.used : null, resetsAt: current ? (w.resetsAt ?? null) : null, ceiling: opts[ceiling],
      left: current ? Math.max(0, opts[ceiling] - w.used) : null, stale: !current };
  }
  return out;
}

// ---- forecast of one task ----------------------------------------------------------------------------------------

export const VERDICT_RANK = { fits: 0, tight: 1, no: 2 };

function against(prof, cap, left) {
  const p50 = prof.p50 / cap.usd, p80 = prof.p80 / cap.usd;
  const verdict = left == null ? null : p80 <= left ? 'fits' : p50 <= left ? 'tight' : 'no';
  return { p50, p80, p80Worst: cap.lo ? prof.p80 / cap.lo : null, left, verdict, draft: Boolean(cap.draft) };
}

// task: { type, family }; ctx: { usage, cal, profiles, sub, now, opts, left? (remaining override per window) }
export function forecastTask(task, ctx) {
  const { usage = null, cal = null, profiles = null, sub = 'main', now = Date.now(), opts = PLAN_DEFAULTS } = ctx;
  const family = task.family && task.family !== 'other' ? task.family : null;
  const prof = profileFor(profiles, task.type || 'other', family);
  const wins = windowsNow(usage, now, opts);
  const base = { type: task.type || 'other', family, profile: prof ? { n: prof.n, p50: prof.p50, p80: prof.p80, basis: prof.basis } : null };
  if (!prof) return { ...base, known: false, verdict: null, reason: 'no-profile', windows: {}, wins };
  const windows = {};
  for (const [key] of WINDOWS) {
    const cap = capacityFor(cal?.[sub]?.[key], family || prof.family || 'sonnet');
    if (!cap) continue;
    const left = ctx.left && key in ctx.left ? ctx.left[key] : wins[key]?.left ?? null;
    windows[key] = against(prof, cap, left);
  }
  const rated = Object.entries(windows).filter(([, w]) => w.verdict);
  if (!Object.keys(windows).length) return { ...base, known: false, verdict: null, reason: 'no-capacity', windows, wins };
  const worst = rated.sort((a, b) => VERDICT_RANK[b[1].verdict] - VERDICT_RANK[a[1].verdict])[0];
  return { ...base, known: true, usd: { p50: prof.p50, p80: prof.p80 }, windows, wins, verdict: worst ? worst[1].verdict : null, binding: worst ? worst[0] : null,
    draft: Object.values(windows).some(w => w.draft) || prof.n < 5 };
}

// ---- wave planner ------------------------------------------------------------------------------------------------

// Cost of the same task on a lighter model: its own profile, else the heavier profile scaled by the models' typical ratio.
function altProfile(profiles, type, from, to) {
  const own = profileFor(profiles, type, to, 3);
  if (own && own.basis === 'type+model') return own;
  const a = profiles?.byFamily?.[from], b = profiles?.byFamily?.[to], base = profileFor(profiles, type, from, 3);
  if (a?.n >= 3 && b?.n >= 3 && a.p50 > 0 && base) { const k = b.p50 / a.p50; return { n: Math.min(a.n, b.n), p50: base.p50 * k, p80: base.p80 * k, basis: 'scaled', type, family: to }; }
  return null;
}

// tasks: [{ id, type, family, priority? }] in the order they would start. Returns the decisions and a summary.
export function planWave(tasks, ctx) {
  const { usage = null, cal = null, profiles = null, sub = 'main', now = Date.now(), opts = PLAN_DEFAULTS } = ctx;
  const wins = windowsNow(usage, now, opts);
  const left = Object.fromEntries(Object.entries(wins).filter(([, w]) => w.left != null).map(([k, w]) => [k, w.left]));
  const order = tasks.map((task, i) => ({ task, i })).sort((a, b) => (a.task.priority ?? 1) - (b.task.priority ?? 1) || a.i - b.i);
  const decisions = new Array(tasks.length);
  const spend = (f, p) => { for (const [k, w] of Object.entries(f.windows)) if (k in left) left[k] = Math.max(0, left[k] - w[p]); };
  const until = (binding) => {
    const keys = binding ? [binding] : Object.keys(wins);
    const at = Math.max(0, ...keys.map(k => wins[k]?.resetsAt || 0));
    return at > now ? at + opts.slackMs : null;
  };
  for (const { task, i } of order) {
    const f = forecastTask(task, { usage, cal, profiles, sub, now, opts, left });
    if (!f.known) {
      // nothing to judge by: go on, unless a window is already at its ceiling
      const full = Object.entries(wins).find(([k, w]) => left[k] <= 0 && w.resetsAt);
      decisions[i] = full ? { id: task.id, decision: 'defer', until: until(full[0]), binding: full[0], forecast: f, reason: 'window-full' } : { id: task.id, decision: 'run', forecast: f, reason: f.reason };
      continue;
    }
    if (f.verdict !== 'no') { decisions[i] = { id: task.id, decision: 'run', forecast: f, reason: f.verdict, tight: f.verdict === 'tight' }; spend(f, 'p50'); continue; }
    // try a lighter model
    let chosen = null;
    for (const alt of (LIGHTER[task.family] || LIGHTER.other)) {
      if (alt === 'haiku' && !HAIKU_OK.has(task.type || 'other')) continue;
      if (!FAMILIES.includes(alt)) continue;
      const prof = altProfile(profiles, task.type || 'other', task.family || 'opus', alt);
      if (!prof) continue;
      const alt2 = forecastTaskWith(prof, alt, { usage, cal, sub, now, opts, left });
      if (alt2 && alt2.verdict && alt2.verdict !== 'no') { chosen = { alt, f: alt2 }; break; }
    }
    if (chosen) { decisions[i] = { id: task.id, decision: 'downgrade', model: chosen.alt, forecast: chosen.f, original: f, reason: 'lighter-model' }; spend(chosen.f, 'p50'); continue; }
    const at = until(f.binding);
    decisions[i] = { id: task.id, decision: 'defer', until: at, binding: f.binding, long: at != null && at - now > opts.longDeferMs, forecast: f, reason: 'over-remainder' };
  }
  const count = (d) => decisions.filter(x => x.decision === d).length;
  return { decisions, run: count('run'), downgrade: count('downgrade'), defer: count('defer'), left };
}

function forecastTaskWith(prof, family, { usage, cal, sub, now, opts, left }) {
  const wins = windowsNow(usage, now, opts);
  const windows = {};
  for (const [key] of WINDOWS) {
    const cap = capacityFor(cal?.[sub]?.[key], family);
    if (cap) windows[key] = against(prof, cap, left && key in left ? left[key] : wins[key]?.left ?? null);
  }
  const rated = Object.entries(windows).filter(([, w]) => w.verdict);
  if (!rated.length) return null;
  const worst = rated.sort((a, b) => VERDICT_RANK[b[1].verdict] - VERDICT_RANK[a[1].verdict])[0];
  return { known: true, type: prof.type, family, profile: { n: prof.n, p50: prof.p50, p80: prof.p80, basis: prof.basis }, usd: { p50: prof.p50, p80: prof.p80 },
    windows, wins, verdict: worst[1].verdict, binding: worst[0], draft: Object.values(windows).some(w => w.draft) || prof.n < 5 };
}

// ---- how many heavy tasks still fit -------------------------------------------------------------------------------

export function heavyTasksLeft({ usage, cal, profiles, sub = 'main', now = Date.now(), opts = PLAN_DEFAULTS, family = null }) {
  const wins = windowsNow(usage, now, opts);
  const g = profiles?.global;
  if (!g || g.n < 3) return null;
  const fam = family || Object.entries(profiles.byFamily || {}).sort((a, b) => b[1].n - a[1].n)[0]?.[0] || 'sonnet';
  let best = null;
  for (const [key] of WINDOWS) {
    const cap = capacityFor(cal?.[sub]?.[key], fam);
    const w = wins[key];
    if (!cap || w?.left == null) continue;
    const each = g.p80 / cap.usd;                 // a heavy task: the p80 of all tasks
    const count = each > 0 ? Math.floor(w.left / each) : null;
    if (count != null && (!best || count < best.count)) best = { count, window: key, heavyUsd: g.p80, frac: each, draft: Boolean(cap.draft || g.n < 8) };
  }
  return best;
}

// ---- a ready-made service around a ledger -----------------------------------------------------------------------------

// ledger: { records() }, getUsage(): the newest limit-queue usage object, getAccounts(): [{ sub, usage }] when there are several, cfg: overrides of PLAN_DEFAULTS and calibration options.
export function createUsageService({ ledger, getUsage, getAccounts = () => [], now = Date.now, cfg = {}, calOpts = {} }) {
  const opts = { ...PLAN_DEFAULTS, ...cfg };
  let calCache = null, profCache = null;
  const calibration = () => {
    const t = now();
    if (!calCache || t - calCache.at > 10 * MIN) calCache = { at: t, value: calibrate(ledger.records(), { now: t, opts: calOpts }) };
    return calCache.value;
  };
  const profiles = () => {
    const t = now();
    if (!profCache || t - profCache.at > 2 * MIN) profCache = { at: t, value: buildProfiles(ledger.records(), { since: t - opts.profileDays * DAY }) };
    return profCache.value;
  };
  const ctx = (extra = {}) => {
    const usage = getUsage();
    return { usage, sub: usage?.sub || 'main', cal: calibration(), profiles: profiles(), now: now(), opts, ...extra };
  };
  return {
    opts, ledger,
    calibration, profiles, getUsage, getAccounts,
    invalidate() { calCache = null; profCache = null; },
    windows: (at = now(), usage = getUsage()) => windowsNow(usage, at, opts),
    forecast: (task, extra) => forecastTask(task, ctx(extra)),
    plan: (tasks, extra) => planWave(tasks, ctx(extra)),
    heavy: (extra) => heavyTasksLeft(ctx(extra)),
    ctx,
  };
}
