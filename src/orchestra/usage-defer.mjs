// Tasks the subscription forecast could not fit are not dropped and not left to the leader's memory: each is stored
// with everything needed to start it (project, agent, text, routing meta) and given a real timer in the orchestrator
// scheduler (orchestra-scheduler.mjs, the same one orchestra_schedule uses; it is on disk, so a restart loses nothing).
// The timer's reason is `usage-wake:<id>`. When it fires, the orchestrator tick calls wake(): after the window reset
// (+ a margin) it re-forecasts everything that is due and starts what fits, in waves, never while the limit queue
// (limit-queue.mjs) still has paused sessions to bring back.
import { randomUUID } from 'node:crypto';

export const WAKE_PREFIX = 'usage-wake:';
export const WAKE_SLACK_MS = 90_000;
export const DEFER_DEFAULTS = Object.freeze({ waveSize: 5, wavePauseMs: 15 * 60_000, maxTries: 3, keepDoneMs: 24 * 3_600_000, maxEntries: 100 });
const MIN = 60_000;

export function deferStore(s) {
  if (!s.usageDefer || typeof s.usageDefer !== 'object' || Array.isArray(s.usageDefer)) s.usageDefer = {};
  const q = s.usageDefer;
  if (!q.entries || typeof q.entries !== 'object' || Array.isArray(q.entries)) q.entries = {};
  if (!Number.isFinite(q.nextWaveAt)) q.nextWaveAt = 0;
  return q;
}

export const waitingDeferred = (s) => Object.values(deferStore(s).entries).filter(e => e.status === 'waiting').sort((a, b) => a.wakeAt - b.wakeAt);
export const wakeReason = (id) => `${WAKE_PREFIX}${id}`;
export const wakeIdOf = (reason) => (typeof reason === 'string' && reason.startsWith(WAKE_PREFIX) ? reason.slice(WAKE_PREFIX.length) : null);

function prune(q, now, opts) {
  for (const [id, e] of Object.entries(q.entries)) {
    if (!e || typeof e !== 'object') delete q.entries[id];
    else if (e.status !== 'waiting' && now - (e.doneAt || e.createdAt) > opts.keepDoneMs) delete q.entries[id];
  }
  const ids = Object.keys(q.entries);
  for (const id of ids.slice(0, Math.max(0, ids.length - opts.maxEntries))) delete q.entries[id];
}

// A timer in the scheduler for this entry. Returns the wake time actually used.
function arm(e, at, deps, now) {
  const rule = deps.schedule({ minutes: Math.min(525_600, Math.max(1, Math.ceil((at - now) / MIN))), reason: wakeReason(e.id) });
  e.schedId = rule.id;
  e.wakeAt = at;
  return at;
}

// Park a task. The timer is created first: a crash in between leaves a timer without a task (a harmless no-op), never a task without a timer.
// task: { dest: {project, agent}, text, meta, type, family, priority, wakeAt }
export function deferTask(s, deps, task, now = Date.now(), opts = DEFER_DEFAULTS) {
  const q = deferStore(s);
  const e = {
    id: randomUUID().slice(0, 8), status: 'waiting', createdAt: now, tries: 0, priority: task.priority ?? 1,
    dest: { project: String(task.dest.project), agent: String(task.dest.agent) }, text: String(task.text),
    meta: JSON.parse(JSON.stringify(task.meta || {})), type: task.type || 'other', family: task.family || null,
    ...(task.suggest ? { suggest: task.suggest } : {}),
  };
  delete e.meta.ownerApproval;
  arm(e, Math.max(task.wakeAt, now + MIN), deps, now);
  q.entries[e.id] = e;
  prune(q, now, opts);
  deps.save?.();
  return e;
}

// A timer that was cancelled (by the owner, or because the orchestrator was switched off) cancels its task.
export function reconcile(s, timers, now = Date.now()) {
  const live = new Set(timers.map(r => r.id));
  let n = 0;
  for (const e of waitingDeferred(s)) if (!live.has(e.schedId) && now - e.createdAt > 2 * MIN) { e.status = 'cancelled'; e.doneAt = now; n++; }
  return n;
}

// deps: schedule({minutes, reason}) -> rule, dispatch(dest, text, meta), plan(tasks) -> { decisions } | null,
//       hold?(now) -> ms (limit queue busy until), save?(), cfg?
// Returns { started: [ids], retryAt, idle }. Never throws for a task that cannot start: it stays waiting with a new timer.
export async function wake(s, id, deps, now = Date.now()) {
  const opts = { ...DEFER_DEFAULTS, ...(deps.cfg || {}) };
  const q = deferStore(s);
  const own = q.entries[id];
  const out = { started: [], retryAt: null, idle: false };
  if (!own || own.status !== 'waiting') { out.idle = true; return out; }
  const later = (at) => { out.retryAt = arm(own, at, deps, now); deps.save?.(); return out; };
  if (own.wakeAt > now) return later(own.wakeAt);
  if (now < q.nextWaveAt) return later(q.nextWaveAt);
  const hold = deps.hold?.(now) || 0;
  if (hold > now) return later(hold);

  const due = waitingDeferred(s).filter(e => e.wakeAt <= now).sort((a, b) => a.priority - b.priority || a.createdAt - b.createdAt);
  let decisions = null;
  try { decisions = deps.plan?.(due.map(e => ({ id: e.id, type: e.type, family: e.family, priority: e.priority })))?.decisions || null; } catch { decisions = null; }
  const verdict = new Map((decisions || []).map(d => [d.id, d]));
  let started = 0;
  for (const e of due) {
    const d = verdict.get(e.id) || { decision: 'run' }; // no forecast: go on rather than hold work back for ever
    if (d.decision === 'run' && started < opts.waveSize) {
      try {
        await deps.dispatch({ project: e.dest.project, agent: e.dest.agent, id: null }, e.text, { ...e.meta, usageWoken: true });
        e.status = 'started'; e.doneAt = now; started++; out.started.push(e.id);
        continue;
      } catch (err) {
        e.tries++; e.lastError = String(err?.message || err).slice(0, 120);
        if (e.tries >= opts.maxTries) { e.status = 'failed'; e.doneAt = now; continue; }
      }
    }
    // does not fit (yet), a lighter model would, the wave is full or the start failed: look again later
    const at = d.decision === 'defer' && Number.isFinite(d.until) && d.until > now ? d.until : now + opts.wavePauseMs;
    if (d.decision === 'downgrade') e.suggest = d.model;
    e.wakeAt = at;
    if (e !== own) continue; // its own timer will come and re-arm it
    arm(e, at, deps, now);
    out.retryAt = at;
  }
  if (started) q.nextWaveAt = now + opts.wavePauseMs;
  // other waiting entries keep their timers; an entry whose timer already fired and was not re-armed above is re-armed here
  prune(q, now, opts);
  deps.save?.();
  return out;
}
