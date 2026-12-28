// Cost profiles: what a task costs from start to report, by task type, with median and p80.
//
// A "work" is every run that belongs to one task: the first run, resumes after a limit or a restart (they share a
// workId), and the helpers the CLI started inside the run (already summed in the run's own usage). Tasks the
// orchestrator delegated carry the workId of their parent in `parent`; the parent's total includes them, its own cost does not.
import { FAMILIES, TASK_TYPES } from './usage-ledger.mjs';

const MIN_PROFILE = 3; // fewer finished tasks than this and a profile is not trusted

export function percentile(values, q) {
  const v = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!v.length) return null;
  const i = (v.length - 1) * q, lo = Math.floor(i), hi = Math.ceil(i);
  return v[lo] + (v[hi] - v[lo]) * (i - lo);
}

const workKey = (r) => r.work || (r.session ? `s:${r.session}` : `r:${r.at}`);

// -> Map(workKey -> { key, parent, project, type, family, usd, ownUsd, tok, runs, start, end, byFamily, agent, effort, sessions, runIds, stopped })
export function groupWorks(records) {
  const works = new Map();
  for (const r of records) {
    if (r.kind === 'probe' || r.kind === 'outcome' || r.kind === 'limits') continue;
    const key = workKey(r);
    let w = works.get(key);
    if (!w) works.set(key, w = { key, parent: r.parent || null, project: r.project || '', type: r.type || 'other', usd: 0, ownUsd: 0, runs: 0, start: r.start ?? r.at, end: r.at,
      tok: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, byFamily: {}, ok: true,
      agent: r.agent || 'claude', effort: null, model: null, sessions: new Set(), runIds: new Set(), taskIds: new Set(), stopped: false });
    w.runs++;
    w.ownUsd += r.usd || 0;
    w.start = Math.min(w.start, r.start ?? r.at);
    w.end = Math.max(w.end, r.at);
    w.ok = w.ok && r.ok !== false;
    w.effort = r.effort || w.effort;
    w.model = r.model || w.model;
    if (r.session) w.sessions.add(r.session);
    if (r.run) w.runIds.add(r.run);
    if (r.task) w.taskIds.add(r.task);
    if (r.at >= w.end) w.stopped = Boolean(r.stop);
    if (r.parent && !w.parent) w.parent = r.parent;
    if (w.type === 'other' && r.type && r.type !== 'other') w.type = r.type; // a later run may carry the better title
    for (const k of Object.keys(w.tok)) w.tok[k] += r.tok?.[k] || 0;
    for (const [fam, m] of Object.entries(r.models || {})) w.byFamily[fam] = (w.byFamily[fam] || 0) + (m.usd || 0);
  }
  // total = own + descendants (guard against cycles)
  const kids = new Map();
  for (const w of works.values()) if (w.parent && works.has(w.parent) && w.parent !== w.key) (kids.get(w.parent) || kids.set(w.parent, []).get(w.parent)).push(w.key);
  const total = (key, seen = new Set()) => {
    if (seen.has(key)) return 0;
    seen.add(key);
    return works.get(key).ownUsd + (kids.get(key) || []).reduce((s, k) => s + total(k, seen), 0);
  };
  for (const w of works.values()) {
    w.usd = total(w.key);
    w.family = Object.entries(w.byFamily).sort((a, b) => b[1] - a[1])[0]?.[0] || 'other';
  }
  return works;
}

const stat = (list) => list.length ? { n: list.length, p50: percentile(list, 0.5), p80: percentile(list, 0.8), max: Math.max(...list) } : null;

// Only roots count for a profile (a delegated child is part of its parent), unless the parent is not in the data.
export function buildProfiles(records, { since = 0 } = {}) {
  const works = groupWorks(records.filter(r => r.at >= since));
  const roots = [...works.values()].filter(w => !w.parent || !works.has(w.parent)).filter(w => w.usd > 0);
  const byType = {}, byTypeFamily = {};
  for (const type of TASK_TYPES) {
    const list = roots.filter(w => w.type === type);
    if (!list.length) continue;
    byType[type] = stat(list.map(w => w.usd));
    for (const fam of [...FAMILIES, 'other']) {
      const sub = list.filter(w => w.family === fam);
      if (sub.length) (byTypeFamily[type] ||= {})[fam] = stat(sub.map(w => w.usd));
    }
  }
  const byFamily = {};
  for (const fam of [...FAMILIES, 'other']) {
    const sub = roots.filter(w => w.family === fam);
    if (sub.length) byFamily[fam] = stat(sub.map(w => w.usd));
  }
  return { byType, byTypeFamily, byFamily, global: stat(roots.map(w => w.usd)), tasks: roots.length };
}

// Best available profile for (type, family): type+family, then type, then everything. null when nothing is known.
export function profileFor(profiles, type, family = null, min = MIN_PROFILE) {
  if (!profiles) return null;
  const ok = (s) => s && s.n >= min;
  const tf = family && profiles.byTypeFamily?.[type]?.[family];
  if (ok(tf)) return { ...tf, basis: 'type+model', type, family };
  const t = profiles.byType?.[type];
  if (ok(t)) return { ...t, basis: 'type', type, family: null };
  const f = family && profiles.byFamily?.[family];
  if (ok(f)) return { ...f, basis: 'model', type: null, family };
  return ok(profiles.global) ? { ...profiles.global, basis: 'all', type: null, family: null } : null;
}

// ---- spend tops ------------------------------------------------------------------------------------------------

// by: 'project' | 'work' | 'type' | 'model'. Probes are kept apart: they are the bot's own overhead.
export function topSpend(records, { since = 0, by = 'project', limit = 5, label = null } = {}) {
  const groups = new Map();
  const bump = (key, r, extra = {}) => {
    const g = groups.get(key) || { key, usd: 0, runs: 0, input: 0, output: 0, cacheRead: 0, cacheCreation: 0, ...extra };
    g.usd += r.usd || 0; g.runs++;
    for (const k of ['input', 'output', 'cacheRead', 'cacheCreation']) g[k] += r.tok?.[k] || 0;
    groups.set(key, g);
  };
  for (const r of records) {
    if (r.at < since) continue;
    if (by === 'work') { if (r.kind !== 'probe') bump(workKey(r), r, { project: r.project, type: r.type, session: r.session }); continue; }
    const key = by === 'project' ? (r.kind === 'probe' ? '(probes)' : r.project || '(none)') : by === 'type' ? r.type || 'other' : r.model || 'other';
    bump(key, r);
  }
  const list = [...groups.values()].sort((a, b) => b.usd - a.usd).slice(0, limit);
  return label ? list.map(g => ({ ...g, label: label(g) })) : list;
}

export const totalSpend = (records, since = 0) => records.filter(r => r.at >= since).reduce((s, r) => s + (r.usd || 0), 0);
