// What became of a task: accepted, reworked, thrown away. Taken only from decisions that were really made; everything else
// stays 'unknown'. The owner's decisions live in the backlog rows (orchestra/outcome.mjs) and are only read here. What that
// field does not hold (a stop, a cancelled or returned item, the orchestrator's mark on a session) is a ledger line of kind
// 'outcome' with ids only.
import { LEDGER_VERSION } from './usage-ledger.mjs';
import { OUTCOMES } from '../orchestra/outcome.mjs';

export { OUTCOMES };

export function outcomeLine({ outcome, run = null, session = null, task = null, by, at = Date.now() }) {
  if (!OUTCOMES.includes(outcome) || (!run && !session && !task)) return null;
  return { v: LEDGER_VERSION, kind: 'outcome', at, outcome, by, ...(run ? { run: String(run).slice(0, 40) } : {}), ...(session ? { session: String(session).slice(0, 64) } : {}), ...(task ? { task: String(task).slice(0, 24) } : {}) };
}

// The difference between two states of the backlog, as marks for the runs it is about.
export function backlogOutcomes(before = [], after = []) {
  const old = new Map(before.map((x) => [x.id, x])), out = [];
  for (const item of after) {
    const was = old.get(item.id), run = was?.run?.id;
    if (!run) continue;
    const same = item.run?.id === run;
    if (item.status === 'cancelled' && was.status !== 'cancelled') out.push({ run, outcome: 'discarded' });
    // Goes back to the queue: rework only if a result was there and was refused. A lost or restarted session is neither.
    else if (!same && item.status === 'todo' && was.status === 'blocked' &&
      (['mismatch', 'unverified'].includes(was.result?.status) || was.review?.status === 'rejected')) out.push({ run, outcome: 'rework' });
  }
  return out;
}

// works: Map from groupWorks(), each with sessions, runIds, start, end, stopped. records: the ledger lines, marks included.
// shared: outcomeRows(state.orchestra), oldest first. They are applied last: a decision of the owner beats a mark made here.
// -> Map(work key -> outcome); a work that is not there is unknown.
export function resolveOutcomes(works, records, shared = []) {
  const out = new Map(), marks = records.filter((r) => r.kind === 'outcome');
  const bySession = new Map();
  for (const w of works.values()) for (const s of w.sessions) (bySession.get(s) || bySession.set(s, []).get(s)).push(w);
  // A stopped task whose session never ran again was dropped.
  for (const w of works.values()) {
    if (w.stopped && ![...w.sessions].some((s) => bySession.get(s).some((x) => x !== w && x.end > w.end))) out.set(w.key, 'discarded');
  }
  const byRun = new Map();
  for (const w of works.values()) for (const id of w.runIds) byRun.set(id, w);
  for (const m of marks) { const w = m.run && byRun.get(m.run); if (w) out.set(w.key, m.outcome); }
  const byTask = new Map();
  for (const w of works.values()) for (const id of w.taskIds) byTask.set(id, w);
  // One finished run, named by its task (a merged branch, the owner's word): a later mark on its session still wins.
  const taskAt = new Map();
  for (const m of marks) { const w = m.task && byTask.get(m.task); if (w) { out.set(w.key, m.outcome); taskAt.set(w.key, m.at); } }
  // A mark on a session covers what it did since the previous mark; a second mark with no work in between corrects the first.
  for (const [session, list] of bySession) {
    const own = marks.filter((m) => m.session === session);
    if (!own.length) continue;
    let from = -Infinity, covered = [];
    for (const m of own) {
      const fresh = list.filter((w) => w.start > from && w.start <= m.at && out.get(w.key) !== 'rework');
      if (fresh.length) covered = fresh;
      for (const w of covered) if (!(taskAt.get(w.key) > m.at)) out.set(w.key, m.outcome);
      from = m.at;
    }
  }
  // By the task; lines written before it was kept are found by the session: the last work started before the decision.
  for (const m of shared) {
    const w = byTask.get(String(m.taskId)) ||
      (bySession.get(m.session) || []).filter((x) => x.start <= m.at).sort((a, b) => b.start - a.start)[0];
    if (w && OUTCOMES.includes(m.status)) out.set(w.key, m.status);
  }
  return out;
}
