// Window capacity calibration. The CLI reports how full each subscription window is (utilization 0..1 in
// rate_limit_event); the ledger knows what this bot spent in the same time. Regressing the first on the second tells how
// much of the window one dollar-equivalent of work eats, per model family, so "task ~X% of the window" can be forecast.
//
// Method (all of it on segments: stretches of time in which the utilization grew by at least `minDelta`):
//   Δu(segment) = Σ_f β_f · z_f(segment) + β_bg · hours(segment)
//   z_f      = Σ_c ω_c · usd_{f,c}   the family's API-equivalent cost, split by token class (input, output, cache read,
//                                    cache write) and re-weighted by the class weights ω_c (fitted, not guessed)
//   β_bg     usage that is not ours (other clients on the same account), per hour
//   capacity_f = 1 / β_f   (dollar-equivalents per whole window)
// Non-negative least squares; intervals from a seeded bootstrap over segments. Little data -> `draft: true`, class
// weights stay at the price ratios (ω = 1), and a family without enough segments inherits the pooled estimate.
import { FAMILIES } from './usage-ledger.mjs';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
export const WINDOW_MS = Object.freeze({ five_hour: 5 * HOUR, seven_day: 7 * DAY });
export const CLASSES = Object.freeze(['input', 'output', 'cacheRead', 'cacheCreation']);
// The relative price of the four token classes is the same for every Claude model: output 5x input, cache read 0.1x, cache write 1.25x.
export const PRICE_RATIO = Object.freeze({ input: 1, output: 5, cacheRead: 0.1, cacheCreation: 1.25 });

// Moments at which Anthropic changed how much a window holds. The utilization is always counted by the rules of the moment, so
// the same dollar moves it differently on the two sides: segments before the last change describe another window.
// Holiday 2026 promotion (Claude help center, "Holiday 2026 usage promotion"): usage counts half in both windows.
export const LIMIT_CHANGES = Object.freeze([Date.UTC(2026, 11, 21, 19), Date.UTC(2027, 0, 4)]);

export const CAL_DEFAULTS = Object.freeze({
  minDelta: 0.02,        // a segment must see at least 2% of the window grow: readings are coarse, and a smaller step biases the fit
  minSegments: 8,        // below this the estimate is a draft
  minFamilySegments: 5,  // segments in which a family matters, else it inherits the pooled estimate
  minClassSegments: 14,  // class weights are fitted only from this many segments
  minWindows: 3,         // distinct windows seen: a few hours of dense data is not a calibration
  minCoverage: 0.3,      // together the segments should span at least 30% of a window
  maxSpread: 3,          // hi/lo of the interval above this -> draft
  minBackground: 12,     // background term only from this many segments
  limitChanges: LIMIT_CHANGES,
  boot: 100,
  seed: 0x1d2f,
});

// ---- tiny numeric helpers -------------------------------------------------------------------------------------

function rng(seed) { // mulberry32
  let a = seed >>> 0;
  return () => { a += 0x6D2B79F5; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32; };
}
export function quantile(sorted, q) {
  if (!sorted.length) return null;
  const i = (sorted.length - 1) * q, lo = Math.floor(i), hi = Math.ceil(i);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo);
}

// min ||A b - y||^2, b >= 0, columns scaled; coordinate descent on the normal equations (a handful of columns).
export function nnls(rows, y, { iters = 600, ridge = 1e-9 } = {}) {
  const n = rows.length, p = n ? rows[0].length : 0;
  if (!n || !p) return new Array(p).fill(0);
  const scale = Array.from({ length: p }, (_, j) => Math.max(1e-12, ...rows.map(r => Math.abs(r[j]))));
  const A = rows.map(r => r.map((v, j) => v / scale[j]));
  const G = Array.from({ length: p }, () => new Array(p).fill(0)), g = new Array(p).fill(0);
  for (let i = 0; i < n; i++) for (let j = 0; j < p; j++) { g[j] += A[i][j] * y[i]; for (let k = 0; k < p; k++) G[j][k] += A[i][j] * A[i][k]; }
  const b = new Array(p).fill(0);
  for (let it = 0; it < iters; it++) {
    let moved = 0;
    for (let j = 0; j < p; j++) {
      let s = g[j];
      for (let k = 0; k < p; k++) if (k !== j) s -= G[j][k] * b[k];
      const next = Math.max(0, s / (G[j][j] + ridge));
      moved = Math.max(moved, Math.abs(next - b[j]));
      b[j] = next;
    }
    if (moved < 1e-12) break;
  }
  return b.map((v, j) => v / scale[j]);
}

// ---- readings -> segments ----------------------------------------------------------------------------------------

const windowLength = (key) => WINDOW_MS[key] || (/five|5h/i.test(key) ? WINDOW_MS.five_hour : /seven|week|7d/i.test(key) ? WINDOW_MS.seven_day : null);
// seven_day_opus and the like count only that family
const familiesOf = (key) => { const f = FAMILIES.find(x => key.toLowerCase().includes(x)); return f ? [f] : [...FAMILIES]; };

function readingsOf(records, sub, key) {
  const out = [];
  for (const r of records) {
    const w = r.win?.[key];
    if ((r.sub || 'main') !== sub || !w || !Number.isFinite(w.u)) continue;
    out.push({ t: r.winAt || r.at, u: w.u, reset: Number.isFinite(w.r) ? Math.round(w.r / 60) * 60 : null });
  }
  return out.sort((a, b) => a.t - b.t);
}

// Per record, per family: the cost split by token class. A family without cost data is left out (its tokens cannot be priced).
function classUsd(m) {
  const mass = CLASSES.reduce((s, c) => s + (m[c] || 0) * PRICE_RATIO[c], 0);
  if (!(m.usd > 0) || !(mass > 0)) return null;
  return CLASSES.map(c => m.usd * ((m[c] || 0) * PRICE_RATIO[c]) / mass);
}

function featuresFor(records, sub, t0, t1, fams) {
  const f = Object.fromEntries(fams.map(x => [x, new Array(CLASSES.length).fill(0)]));
  for (const r of records) {
    if ((r.sub || 'main') !== sub || r.at <= t0) continue;
    const dur = Math.max(1000, (r.at - (r.start ?? r.at)));
    const s = r.at - dur;
    if (s >= t1) continue;
    const share = Math.max(0, Math.min(r.at, t1) - Math.max(s, t0)) / dur;
    if (share <= 0) continue;
    for (const fam of fams) {
      const cls = r.models?.[fam] ? classUsd(r.models[fam]) : null;
      if (cls) for (let i = 0; i < cls.length; i++) f[fam][i] += cls[i] * share;
    }
  }
  return f;
}

export function buildSegments(records, { sub = 'main', key = 'five_hour', opts = CAL_DEFAULTS, firstRecordAt = null } = {}) {
  const L = windowLength(key);
  const fams = familiesOf(key);
  const first = firstRecordAt ?? (records.length ? Math.min(...records.map(r => r.start ?? r.at)) : Infinity);
  const byWindow = new Map();
  for (const rd of readingsOf(records, sub, key)) {
    if (rd.reset == null) continue; // without the reset time the window is unknown
    if (!byWindow.has(rd.reset)) byWindow.set(rd.reset, []);
    byWindow.get(rd.reset).push(rd);
  }
  const segments = [];
  for (const [reset, list] of byWindow) {
    const start = L ? reset * 1000 - L : null;
    const pts = [];
    // At the start of a window the utilization is zero: a free first point, if the ledger already existed then.
    if (start != null && start >= first && list[0].t > start) pts.push({ t: start, u: 0 });
    for (const rd of list) if (!pts.length || rd.t > pts.at(-1).t) pts.push({ t: rd.t, u: rd.u });
    let from = pts[0];
    for (let i = 1; i < pts.length; i++) {
      const p = pts[i];
      if (p.u < from.u - 1e-9) { from = p; continue; }                // a glitch: start again from here
      if (p.u - from.u >= opts.minDelta) {
        segments.push({ t0: from.t, t1: p.t, du: p.u - from.u, hours: (p.t - from.t) / HOUR, f: featuresFor(records, sub, from.t, p.t, fams), reset });
        from = p;
      }
    }
  }
  return segments.sort((a, b) => a.t0 - b.t0);
}

// ---- fitting -----------------------------------------------------------------------------------------------------

function classTotals(seg, fams) { return CLASSES.map((_, i) => fams.reduce((s, f) => s + seg.f[f][i], 0)); }

function fitOnce(segs, fams, opts, { fitClasses, pooledOnly = false, background }) {
  const y = segs.map(s => s.du);
  let omega = CLASSES.map(() => 1), beta = fams.map(() => 0), bg = 0;
  for (let round = 0; round < (fitClasses ? 8 : 1); round++) {
    // 1. family coefficients (and the background rate) for the current class weights
    const z = segs.map(s => fams.map(f => s.f[f].reduce((a, v, i) => a + v * omega[i], 0)));
    const cols = pooledOnly ? z.map(r => [r.reduce((a, v) => a + v, 0)]) : z;
    const rows = background ? cols.map((c, i) => [...c, segs[i].hours]) : cols;
    const b = nnls(rows, y);
    beta = pooledOnly ? fams.map(() => b[0]) : b.slice(0, fams.length);
    bg = background ? b[b.length - 1] : 0;
    if (!fitClasses) break;
    // 2. class weights for the current family coefficients; the mean weight (by cost mass) is pinned to 1, the scale lives in beta
    const X = segs.map(s => CLASSES.map((_, i) => fams.reduce((a, f, k) => a + beta[k] * s.f[f][i], 0)));
    const yy = segs.map((s, i) => y[i] - bg * s.hours);
    const w = nnls(X, yy);
    const mass = CLASSES.map((_, i) => X.reduce((a, r) => a + r[i], 0));
    const total = mass.reduce((a, v) => a + v, 0);
    const bar = total > 0 ? w.reduce((a, v, i) => a + v * mass[i], 0) / total : 0;
    if (!(bar > 0)) break;
    // a class that hardly occurs stays at its price
    const next = w.map((v, i) => (mass[i] / total < 0.02 ? 1 : v / bar));
    const moved = Math.max(...next.map((v, i) => Math.abs(v - omega[i])));
    omega = next;
    if (moved < 1e-4) { // settle the family coefficients once more with the final weights
      const z2 = segs.map(s => fams.map(f => s.f[f].reduce((a, v, i) => a + v * omega[i], 0)));
      const c2 = pooledOnly ? z2.map(r => [r.reduce((a, v) => a + v, 0)]) : z2;
      const b2 = nnls(background ? c2.map((c, i) => [...c, segs[i].hours]) : c2, y);
      beta = pooledOnly ? fams.map(() => b2[0]) : b2.slice(0, fams.length);
      bg = background ? b2[b2.length - 1] : 0;
      break;
    }
  }
  return { omega, beta, bg };
}

const capOf = (beta) => (beta > 1e-12 ? 1 / beta : null);

// records: ledger lines (claude). Returns an estimate for one (sub, window key) or null when there is nothing to fit.
export function fitWindow(records, { sub = 'main', key = 'five_hour', opts = {}, now = Date.now() } = {}) {
  const o = { ...CAL_DEFAULTS, ...opts };
  const fams = familiesOf(key);
  const seen = buildSegments(records, { sub, key, opts: o }).filter(s => fams.some(f => s.f[f].some(v => v > 0)));
  if (!seen.length) return null;
  const changedAt = Math.max(...o.limitChanges.filter(at => at <= now && seen.some(s => s.t0 < at)), 0);
  const fresh = seen.filter(s => s.t0 >= changedAt);
  const segs = fresh.length >= o.minSegments ? fresh : seen; // too few yet: the mixed history, marked as a draft
  const L = windowLength(key);
  // A family has its own coefficient when it appears in enough segments; otherwise it inherits the pooled one.
  const famSegs = Object.fromEntries(fams.map(f => [f, segs.filter(s => s.f[f].reduce((x, v) => x + v, 0) > 0).length]));
  const own = fams.filter(f => famSegs[f] >= o.minFamilySegments);
  const fitClasses = segs.length >= o.minClassSegments;
  const background = segs.length >= o.minBackground;
  const model = (rows, pooledOnly) => fitOnce(rows, fams, o, { fitClasses, pooledOnly, background });
  const main = model(segs, own.length === 0);
  // A family without its own data (or whose own coefficient came out zero: it hardly moves the window) takes the pooled estimate.
  const pooled = own.length === 0 ? main : model(segs, true);
  const ownBeta = (m, f) => m.beta[fams.indexOf(f)] > 1e-12 && own.includes(f);
  const betaOf = (m, p, f) => (ownBeta(m, f) ? m.beta : p.beta)[fams.indexOf(f)];

  // bootstrap over segments
  const rand = rng(o.seed);
  const boots = Object.fromEntries(fams.map(f => [f, []]));
  const classBoots = CLASSES.map(() => []);
  for (let b = 0; b < o.boot; b++) {
    const pick = Array.from({ length: segs.length }, () => segs[Math.floor(rand() * segs.length)]);
    const m = fitOnce(pick, fams, o, { fitClasses, pooledOnly: own.length === 0, background });
    const p = own.length === 0 ? m : fitOnce(pick, fams, o, { fitClasses, pooledOnly: true, background });
    for (const f of fams) { const c = capOf(betaOf(m, p, f)); if (c != null) boots[f].push(c); }
    m.omega.forEach((w, i) => classBoots[i].push(w));
  }

  // typical mix per family over the last two weeks: how many tokens one dollar-equivalent is, and how the class weights act on it
  const recent = records.filter(r => (r.sub || 'main') === sub && r.at >= now - 14 * DAY);
  const mix = {};
  for (const f of fams) {
    let usd = 0, fresh = 0, all = 0, weighted = 0;
    for (const r of recent) {
      const m = r.models?.[f];
      const cls = m ? classUsd(m) : null;
      if (!cls) continue;
      usd += m.usd; fresh += m.input + m.output + m.cacheCreation; all += m.input + m.output + m.cacheRead + m.cacheCreation;
      weighted += cls.reduce((a, v, i) => a + v * main.omega[i], 0);
    }
    mix[f] = usd > 0 ? { tokensPerUsd: fresh / usd, allTokensPerUsd: all / usd, adjust: weighted / usd } : null;
  }

  const capacity = {};
  for (const f of fams) {
    const beta = betaOf(main, pooled, f), c = capOf(beta);
    const sorted = boots[f].sort((a, b) => a - b);
    const lo = quantile(sorted, 0.1), hi = quantile(sorted, 0.9);
    const adjust = mix[f]?.adjust ?? 1;
    capacity[f] = c == null ? null : {
      usd: c / adjust, lo: lo == null ? null : lo / adjust, hi: hi == null ? null : hi / adjust, // dollar-equivalents of real spend
      tokens: mix[f] ? Math.round(c / adjust * mix[f].tokensPerUsd) : null,                  // input + output + cache writes, at the recent mix
      tokensAll: mix[f] ? Math.round(c / adjust * mix[f].allTokensPerUsd) : null,            // plus cache reads
      adjust, source: ownBeta(main, f) ? 'fit' : 'pooled', segments: famSegs[f],
    };
  }
  const span = segs.reduce((s, x) => s + (x.t1 - x.t0), 0);
  const coverage = L ? segs.reduce((s, x) => s + x.du, 0) : null; // sum of observed utilization growth, in windows
  const reasons = [];
  if (segs.length < o.minSegments) reasons.push('few-segments');
  if (new Set(segs.map(x => x.reset)).size < o.minWindows) reasons.push('few-windows');
  if (coverage != null && coverage < o.minCoverage) reasons.push('little-coverage');
  const worst = Object.values(capacity).filter(c => c && c.lo && c.hi).reduce((m, c) => Math.max(m, c.hi / c.lo), 1);
  if (worst > o.maxSpread) reasons.push('wide-interval');
  if (Object.values(capacity).every(c => !c)) reasons.push('no-signal');
  if (changedAt && segs === seen) reasons.push('limit-changed');
  return {
    sub, key, segments: segs.length, spanMs: span, coverage, draft: reasons.length > 0, reasons,
    weights: Object.fromEntries(CLASSES.map((c, i) => {
      const sorted = classBoots[i].sort((a, b) => a - b);
      return [c, { w: main.omega[i], lo: quantile(sorted, 0.1), hi: quantile(sorted, 0.9), source: fitClasses && main.omega[i] !== 1 ? 'fit' : 'prior' }];
    })),
    backgroundPerHour: main.bg, capacity, at: now, ...(changedAt ? { changedAt } : {}),
  };
}

// All subs and windows found in the records: { [sub]: { [key]: estimate } }
export function calibrate(records, { opts = {}, now = Date.now() } = {}) {
  const out = {};
  const keys = new Set(), subs = new Set();
  for (const r of records) {
    if (!r.win) continue;
    subs.add(r.sub || 'main');
    for (const k of Object.keys(r.win)) keys.add(k);
  }
  for (const sub of subs) for (const key of keys) {
    const est = fitWindow(records, { sub, key, opts, now });
    if (est) (out[sub] ||= {})[key] = est;
  }
  return out;
}

// One family's capacity of one window, with a fallback to the best known family when this one has no signal.
export function capacityFor(estimate, family) {
  if (!estimate) return null;
  const direct = estimate.capacity?.[family];
  if (direct) return { ...direct, family, draft: estimate.draft || direct.source !== 'fit' };
  const any = Object.entries(estimate.capacity || {}).filter(([, c]) => c).sort((a, b) => b[1].segments - a[1].segments)[0];
  return any ? { ...any[1], family: any[0], draft: true, borrowed: true } : null;
}
