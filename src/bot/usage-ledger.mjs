// Usage ledger: one JSON line per run of Claude, Codex or Antigravity (tokens by class and model, cost, effort, project, session, task type,
// time, and the subscription windows the CLI reported). It is the raw material for window calibration, cost profiles
// and forecasts (usage-calibrate.mjs, usage-profiles.mjs, usage-plan.mjs).
//
// Never stored: prompt text, answers, stderr, titles. A record holds ids and numbers; the task type is derived from the
// title and the task text at write time and only the type is kept.
//
// Lines of other agents carry the model id instead of a family and no price. A Codex line has `cx`: how full the weekly
// window was before and after the run (usage-codex-live.mjs). Lines of kind `outcome` say what became of a task
// (usage-outcome.mjs). Everything that calibrates or forecasts Claude reads records(); all() is the whole file.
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
// 'lead': a turn of the orchestrator itself; set by the bot, never guessed from words.
export const TASK_TYPES = Object.freeze([...TYPE_RULES.map(([type]) => type), 'lead', 'other']);

// English rules live here; other languages add words through the locale catalog (key usage.type.<type>), whatever the current language is.
const typeRules = () => TYPE_RULES.map(([type, re]) => {
  const extra = data(`usage.type.${type}`, null, { ORBIT_LANG: 'ru' });
  return [type, extra instanceof RegExp ? [re, extra] : [re]];
});
const spaced = (text) => String(text || '').replace(/[_/.-]+/g, ' ');

// A task text names many things in passing ("run the tests", "do not deploy"), so the words are counted and the ones at the
// start weigh more: that is where the task says what it wants. Standing instructions about commits and reports are left out.
function classifyText(text) {
  const own = String(text || '').split('Backlog objective: ').at(-1).slice(0, 6000);
  const chores = data('usage.chores', null, { ORBIT_LANG: 'ru' });
  const words = own.split(/\n+|(?<=[.!?])\s+/)
    .filter((line) => !/\b(?:commit|push|report|approval)\b/i.test(line) && !(chores instanceof RegExp && chores.test(line))).join('\n');
  const body = spaced(words.replace(/\S*\/\S+/g, ' ')).slice(0, 3000); // a path names a file, not the kind of work
  let best = 'other', top = 0;
  for (const [type, list] of typeRules()) {
    let score = 0;
    for (const re of list) {
      let hits = 0;
      for (const m of body.matchAll(new RegExp(re.source, `${re.flags}g`))) {
        if (++hits > 6) break;
        score += m.index < 160 ? 4 : m.index < 700 ? 2 : 1;
      }
    }
    if (score > top) { top = score; best = type; }
  }
  return best;
}

// The title decides when it says enough; otherwise the text of the task does. Only the type leaves this function.
export function classifyTask(title = '', project = '', text = '') {
  const head = spaced(`${title} ${project}`).slice(0, 400);
  const hit = typeRules().find(([, list]) => list.some((re) => re.test(head)));
  return hit ? hit[0] : text ? classifyText(text) : 'other';
}

// ---- building a record --------------------------------------------------------------------------------------

const num = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.round(Number(v) * 1e6) / 1e6 : 0);
const EMPTY = () => ({ input: 0, output: 0, cacheRead: 0, cacheCreation: 0, usd: 0 });

// The key of a model in a line: a family for Claude, the id itself for the others.
const modelKey = (agent, id) => (agent === 'claude' ? modelFamily(id) : String(id || '').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').slice(0, 48) || 'other');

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
  effort = null, model = null, sub = null, ok = true, agent = 'claude', orchestra = false, cx = null, run = null, stopped = false, fork = null, task = null, ag = null }) {
  const u = acc?.usage, claude = agent === 'claude';
  const windows = claude ? windowsOf(acc?.rateLimit) : null; // Claude windows only: a proxy may answer in the same format
  if (!u && !windows && !cx && !ag?.before && !ag?.after) return null;
  const models = {};
  const src = u?.models && Object.keys(u.models).length ? u.models
    : u ? { [acc.model || model || 'other']: { input: u.input, output: u.output, cacheRead: u.cacheRead, cacheCreation: u.cacheCreation, costUsd: u.costUsd } } : {};
  // A price the CLI made up for a model it does not sell is not a cost.
  for (const [id, m] of Object.entries(src)) addTo(models[modelKey(agent, id)] ||= EMPTY(), claude ? m : { ...m, usd: 0, costUsd: 0 });
  const tok = EMPTY();
  for (const m of Object.values(models)) addTo(tok, m);
  const dominant = Object.entries(models).sort((a, b) => (b[1].usd - a[1].usd) || ((b[1].input + b[1].output) - (a[1].input + a[1].output)))[0];
  // A breakdown that does not carry the cost keeps the run total on the dominant family.
  const total = claude ? num(u?.costUsd) : 0;
  if (total && !tok.usd && dominant) { dominant[1].usd = total; tok.usd = total; }
  return {
    v: LEDGER_VERSION, kind, at: Math.round(endedAt), start: Math.round(startedAt ?? endedAt), agent, ok: Boolean(ok),
    ...(claude ? { sub: sub || 'main' } : {}), project: String(project || '').slice(0, 80), session: acc?.convId ? String(acc.convId).slice(0, 64) : null,
    work: workId ? String(workId).slice(0, 40) : null, ...(parentWork ? { parent: String(parentWork).slice(0, 40) } : {}),
    type: kind === 'probe' ? 'probe' : (TASK_TYPES.includes(type) ? type : classifyTask(title, project)), ...(orchestra ? { orch: true } : {}),
    effort: effort ? String(effort).slice(0, 12) : null, model: dominant?.[0] || modelKey(agent, acc?.model || model), turns: num(u?.turns),
    tok: { input: tok.input, output: tok.output, cacheRead: tok.cacheRead, cacheCreation: tok.cacheCreation, ...(num(u?.thinking) ? { thinking: num(u.thinking) } : {}) }, usd: tok.usd,
    models, ...(windows ? { win: windows, winAt: Math.round(acc?.rateLimitAt || endedAt) } : {}),
    ...(cx ? { cx } : {}), ...(ag?.before || ag?.after ? { ag } : {}), ...(run ? { run: String(run).slice(0, 40) } : {}), ...(task ? { task: String(task).slice(0, 24) } : {}), ...(stopped ? { stop: true } : {}), ...(fork ? { fork: String(fork).slice(0, 64) } : {}),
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
//
// A fork (--fork-session) is a new session that starts from the total of its parent. Its first line is compared with the
// parent (`fork` names it). Lines written before that field existed are known by their speed: one session writes 40-70
// tokens a second, several helpers a few times that. Their parent is the line of the same project with the largest total that still fits into theirs; with no such line
// what the run itself used is unknown and counts as nothing, rather than as the whole life of the session.
const COUNTERS = ['input', 'output', 'cacheRead', 'cacheCreation', 'usd'];
const MAX_OUTPUT_PER_SEC = 400, INHERITED_OUTPUT = 5000, PARENT_LATE_MS = 10 * 60_000;
const countOf = (models, fam, c) => models[fam]?.[c] || 0;
const wentDown = (prev, next) => Object.keys(prev).some(fam => COUNTERS.some(c => countOf(next, fam, c) < countOf(prev, fam, c) - 1e-6));
const tooFast = (r, output) => output > INHERITED_OUTPUT && output / Math.max(1, (r.at - (r.start ?? r.at)) / 1000) > MAX_OUTPUT_PER_SEC;

export function perRunRecords(records) {
  const last = new Map(); // agent:session -> what the CLI reported last
  const counted = (r) => r.session && r.kind !== 'probe' && r.kind !== 'outcome' && r.models && Object.keys(r.models).length;
  const lines = new Map(); // agent:project -> lines with totals, for the parents of forks
  const place = (r) => `${r.agent || 'claude'}:${r.project || ''}`;
  for (const r of records) if (counted(r)) (lines.get(place(r)) || lines.set(place(r), []).get(place(r))).push(r);
  const total = (r) => r.usd || r.tok?.output || 0;
  const parentOf = (r) => {
    let best = null;
    for (const p of lines.get(place(r)) || []) {
      if (p.at > r.at + PARENT_LATE_MS) break;
      if (p.session === r.session || (r.fork && p.session !== r.fork) || (best && total(p) <= total(best)) || wentDown(p.models, r.models)) continue;
      best = p;
    }
    return best;
  };
  return records.map((r) => {
    if (!counted(r)) return r;
    const key = `${r.agent || 'claude'}:${r.session}`;
    let before = last.get(key);
    last.set(key, { models: r.models, thinking: r.tok?.thinking });
    if (!before && (r.fork || tooFast(r, r.tok?.output || 0))) {
      const parent = parentOf(r), own = (r.tok?.output || 0) - (parent?.tok?.output || 0);
      if (tooFast(r, own)) before = last.get(key); // the right parent is not in the file
      else if (parent) before = { models: parent.models, thinking: parent.tok?.thinking };
    }
    const prev = before?.models;
    if (!prev || wentDown(prev, r.models)) return r;
    const models = {}, tok = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 };
    let usd = 0;
    for (const fam of Object.keys(r.models)) {
      const m = Object.fromEntries(COUNTERS.map(c => [c, Math.round(Math.max(0, countOf(r.models, fam, c) - countOf(prev, fam, c)) * 1e6) / 1e6]));
      if (!COUNTERS.some(c => m[c] > 0)) continue; // not used in this run
      models[fam] = m;
      for (const c of Object.keys(tok)) tok[c] += m[c];
      usd += m.usd;
    }
    const model = Object.entries(models).sort((a, b) => b[1].usd - a[1].usd)[0]?.[0] || r.model;
    const thinking = r.tok?.thinking ? Math.max(0, r.tok.thinking - (before.thinking || 0)) : 0;
    return { ...r, model, models, tok: { ...tok, ...(thinking ? { thinking } : {}) }, usd };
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
    const alive = new Set(all.filter(r => r.at >= since && r.session && r.kind !== 'outcome').map(r => r.session));
    const baseline = new Map(all.filter(r => r.at < since && r.kind !== 'outcome' && alive.has(r.session)).map(r => [r.session, r]));
    const keep = [...baseline.values(), ...all.filter(r => r.at >= since)];
    const tmp = `${file}.${process.pid}.tmp`;
    fsApi.writeFileSync(tmp, keep.map(r => JSON.stringify(r)).join('\n') + (keep.length ? '\n' : ''), { mode: 0o600 });
    fsApi.renameSync(tmp, file);
    return true;
  } catch { return false; }
}

// A small cache so /usage and the orchestrator line do not re-read the file on every call.
export function createLedger(file, { fsApi = fs, now = Date.now } = {}) {
  let cache = null; // { size, mtimeMs, records, all }
  const load = () => {
    try {
      const st = fsApi.statSync(file);
      if (cache && cache.size === st.size && cache.mtimeMs === st.mtimeMs) return cache;
      const since = now() - LEDGER_KEEP_MS;
      const records = perRunRecords(parseLedger(fsApi.readFileSync(file, 'utf8'))).filter(r => r.at >= since);
      const claude = records.filter(r => (r.agent || 'claude') === 'claude' && r.kind !== 'outcome');
      return cache = { size: st.size, mtimeMs: st.mtimeMs, records: claude, all: records };
    } catch { cache = null; return { records: [], all: [] }; }
  };
  return {
    file,
    records: () => load().records, // the runs of Claude
    all: () => load().all,         // every agent, and what became of the tasks
    append(rec) { const ok = appendRecord(file, rec, { fsApi }); if (ok) cache = null; return ok; },
    compact() { const done = compactLedger(file, now(), { fsApi }); if (done) cache = null; return done; },
  };
}
