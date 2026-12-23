// Usage ledger: one JSON line per Claude CLI run (tokens by class and model, cost, effort, project, session, task type,
// time, and the subscription windows the CLI reported). It is the raw material for window calibration, cost profiles
// and forecasts (usage-calibrate.mjs, usage-profiles.mjs, usage-plan.mjs).
//
// Never stored: prompt text, answers, stderr, titles. A record holds ids and numbers; the task type is derived from the
// title at write time and only the type is kept.
import fs from 'node:fs';
import path from 'node:path';
import { data } from '../i18n.mjs';

export const LEDGER_VERSION = 1;
const DAY = 86_400_000;
export const LEDGER_KEEP_MS = 45 * DAY;       // the week window needs 7 days; the rest is for profiles
const COMPACT_OVER_BYTES = 8 * 1024 * 1024;

export const FAMILIES = Object.freeze(['opus', 'sonnet', 'haiku']);

// "claude-opus-4-1-20250805", "opus", "sonnet[1m]", "claude-haiku-5-5" -> 'opus' | 'sonnet' | 'haiku' | 'other'
export function modelFamily(name) {
  const s = String(name || '').toLowerCase();
  for (const f of FAMILIES) if (s.includes(f)) return f;
  return 'other';
}

// ---- task type from title/project: plain rules, first match wins ----------------------------------------------

const TYPE_RULES = [
  ['audit', /\b(?:audit|review|security|pentest|vulnerab\w*|inspect\w*)\b/i],
  ['bug', /\b(?:bugs?|fix(?:es|ed|ing)?|hotfix|crash\w*|regress\w*|broken|error|fails?|failing|issue)\b/i],
  ['infra', /\b(?:deploy\w*|docker\w*|ci|cd|systemd|nginx|infra\w*|server|migrat\w*|ssl|cron|backup|devops|kubernetes|k8s|terraform|restart)\b/i],
  ['research', /\b(?:research|investigat\w*|compare|analy[sz]e|analysis|explore|study|benchmark|survey)\b/i],
  ['test', /\b(?:tests?|testing|coverage|e2e|spec)\b/i],
  ['docs', /\b(?:docs?|documentation|readme|changelog|comment)\b/i],
  ['feature', /\b(?:add|implement\w*|feat(?:ure)?|build|create|new|support|introduce|refactor\w*|redesign|improve\w*)\b/i],
];
export const TASK_TYPES = Object.freeze([...TYPE_RULES.map(([type]) => type), 'other']);

// English rules live here; other languages add words through the locale catalog (key usage.type.<type>), whatever the current language is.
export function classifyTask(title = '', project = '') {
  const text = `${title} ${project}`.replace(/[_/.-]+/g, ' ').slice(0, 400);
  for (const [type, re] of TYPE_RULES) {
    if (re.test(text)) return type;
    const extra = data(`usage.type.${type}`, null, { ORBIT_LANG: 'ru' });
    if (extra instanceof RegExp && extra.test(text)) return type;
  }
  return 'other';
}

// ---- building a record --------------------------------------------------------------------------------------

const num = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.round(Number(v) * 1e6) / 1e6 : 0);
const EMPTY = () => ({ input: 0, output: 0, cacheRead: 0, cacheCreation: 0, usd: 0 });

function addTo(dst, src) {
  dst.input += num(src.input); dst.output += num(src.output);
  dst.cacheRead += num(src.cacheRead); dst.cacheCreation += num(src.cacheCreation);
  dst.usd += num(src.usd ?? src.costUsd);
}

// All windows of a rate_limit_info as { key: { u, r } } (u: 0..1, r: reset, seconds since epoch).
export function windowsOf(rateLimit) {
  const raw = rateLimit?.unifiedWindows && typeof rateLimit.unifiedWindows === 'object' ? rateLimit.unifiedWindows : null;
  if (!raw) return null;
  const out = {};
  for (const [key, w] of Object.entries(raw).slice(0, 8)) {
    if (!w || !Number.isFinite(w.utilization) || !/^[a-z0-9_]{1,40}$/i.test(key)) continue;
    out[key] = { u: Math.min(1, Math.max(0, w.utilization)), r: Number.isFinite(w.resetsAt) ? Math.round(w.resetsAt) : null };
  }
  return Object.keys(out).length ? out : null;
}

// acc: the parser accumulator (usage, model, rateLimit, rateLimitAt, convId). Returns null when nothing is worth a line.
export function buildRecord({ kind = 'run', acc, startedAt, endedAt = Date.now(), workId = null, parentWork = null, project = '', title = '', type = null,
  effort = null, model = null, sub = null, ok = true, agent = 'claude', orchestra = false }) {
  const u = acc?.usage;
  const windows = windowsOf(acc?.rateLimit);
  if (!u && !windows) return null;
  const models = {};
  const src = u?.models && Object.keys(u.models).length ? u.models
    : u ? { [acc.model || model || 'other']: { input: u.input, output: u.output, cacheRead: u.cacheRead, cacheCreation: u.cacheCreation, costUsd: u.costUsd } } : {};
  for (const [id, m] of Object.entries(src)) addTo(models[modelFamily(id)] ||= EMPTY(), m);
  const tok = EMPTY();
  for (const m of Object.values(models)) addTo(tok, m);
  const dominant = Object.entries(models).sort((a, b) => (b[1].usd - a[1].usd) || ((b[1].input + b[1].output) - (a[1].input + a[1].output)))[0];
  // A breakdown that does not carry the cost keeps the run total on the dominant family.
  const total = num(u?.costUsd);
  if (total && !tok.usd && dominant) { dominant[1].usd = total; tok.usd = total; }
  return {
    v: LEDGER_VERSION, kind, at: Math.round(endedAt), start: Math.round(startedAt ?? endedAt), agent, ok: Boolean(ok),
    sub: sub || 'main', project: String(project || '').slice(0, 80), session: acc?.convId ? String(acc.convId).slice(0, 64) : null,
    work: workId ? String(workId).slice(0, 40) : null, ...(parentWork ? { parent: String(parentWork).slice(0, 40) } : {}),
    type: kind === 'probe' ? 'probe' : (TASK_TYPES.includes(type) ? type : classifyTask(title, project)), ...(orchestra ? { orch: true } : {}),
    effort: effort ? String(effort).slice(0, 12) : null, model: dominant?.[0] || modelFamily(acc?.model || model), turns: num(u?.turns),
    tok: { input: tok.input, output: tok.output, cacheRead: tok.cacheRead, cacheCreation: tok.cacheCreation }, usd: tok.usd,
    models, ...(windows ? { win: windows, winAt: Math.round(acc?.rateLimitAt || endedAt) } : {}),
  };
}

// ---- disk ---------------------------------------------------------------------------------------------------

export const ledgerPath = (dataDir) => path.join(dataDir, 'usage', 'ledger.jsonl');

export function appendRecord(file, rec, { fsApi = fs } = {}) {
  if (!rec) return false;
  try {
    fsApi.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fsApi.appendFileSync(file, `${JSON.stringify(rec)}\n`, { mode: 0o600 });
    return true;
  } catch { return false; }
}

export function parseLedger(text, since = 0) {
  const out = [];
  for (const line of String(text).split('\n')) {
    if (!line.startsWith('{')) continue;
    try {
      const r = JSON.parse(line);
      if (r && r.v === LEDGER_VERSION && Number.isFinite(r.at) && r.at >= since) out.push(r);
    } catch {}
  }
  return out.sort((a, b) => a.at - b.at);
}

// `claude -p --resume` reports total_cost_usd and modelUsage for the whole session so far, not for this run. The file keeps
// what the CLI said; every reader works with the difference to the previous line of the same session. A line where any
// counter went down is a session that started counting again: it is taken as it is.
const COUNTERS = ['input', 'output', 'cacheRead', 'cacheCreation', 'usd'];
export function perRunRecords(records) {
  const last = new Map(); // agent:session -> models as reported
  return records.map((r) => {
    if (!r.session || r.kind === 'probe' || !r.models || !Object.keys(r.models).length) return r;
    const key = `${r.agent || 'claude'}:${r.session}`;
    const prev = last.get(key);
    last.set(key, r.models);
    if (!prev) return r;
    const now = (fam, c) => r.models[fam]?.[c] || 0;
    if (Object.keys(prev).some(fam => COUNTERS.some(c => now(fam, c) < (prev[fam][c] || 0) - 1e-6))) return r;
    const models = {}, tok = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 };
    let usd = 0;
    for (const fam of Object.keys(r.models)) {
      const m = Object.fromEntries(COUNTERS.map(c => [c, Math.round(Math.max(0, now(fam, c) - (prev[fam]?.[c] || 0)) * 1e6) / 1e6]));
      if (!COUNTERS.some(c => m[c] > 0)) continue; // not used in this run
      models[fam] = m;
      for (const c of Object.keys(tok)) tok[c] += m[c];
      usd += m.usd;
    }
    const model = Object.entries(models).sort((a, b) => b[1].usd - a[1].usd)[0]?.[0] || r.model;
    return { ...r, model, models, tok, usd };
  });
}

export function readRecords(file, since = 0, { fsApi = fs } = {}) {
  try { return parseLedger(fsApi.readFileSync(file, 'utf8'), since); } catch { return []; }
}

// Drop what is older than the keep time once the file has grown; atomic rewrite.
export function compactLedger(file, now = Date.now(), { fsApi = fs, keepMs = LEDGER_KEEP_MS, minBytes = COMPACT_OVER_BYTES } = {}) {
  try {
    if (fsApi.statSync(file).size < minBytes) return false;
    const all = readRecords(file, 0, { fsApi }), since = now - keepMs;
    // The last old line of a session that goes on is the baseline of its running totals (perRunRecords).
    const alive = new Set(all.filter(r => r.at >= since && r.session).map(r => r.session));
    const baseline = new Map(all.filter(r => r.at < since && alive.has(r.session)).map(r => [r.session, r]));
    const keep = [...baseline.values(), ...all.filter(r => r.at >= since)];
    const tmp = `${file}.${process.pid}.tmp`;
    fsApi.writeFileSync(tmp, keep.map(r => JSON.stringify(r)).join('\n') + (keep.length ? '\n' : ''), { mode: 0o600 });
    fsApi.renameSync(tmp, file);
    return true;
  } catch { return false; }
}

// A small cache so /usage and the orchestrator line do not re-read the file on every call.
export function createLedger(file, { fsApi = fs, now = Date.now } = {}) {
  let cache = null; // { size, mtimeMs, records }
  const load = () => {
    try {
      const st = fsApi.statSync(file);
      if (cache && cache.size === st.size && cache.mtimeMs === st.mtimeMs) return cache.records;
      const since = now() - LEDGER_KEEP_MS;
      const records = perRunRecords(parseLedger(fsApi.readFileSync(file, 'utf8'))).filter(r => r.at >= since);
      cache = { size: st.size, mtimeMs: st.mtimeMs, records };
      return records;
    } catch { cache = null; return []; }
  };
  return {
    file,
    records: load,
    append(rec) { const ok = appendRecord(file, rec, { fsApi }); if (ok) cache = null; return ok; },
    compact() { const done = compactLedger(file, now(), { fsApi }); if (done) cache = null; return done; },
  };
}
