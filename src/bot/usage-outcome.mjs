// What became of a task: accepted, reworked, thrown away. Taken only from decisions that were really made (the backlog, a stop,
// the orchestrator's own mark); everything else stays 'unknown'. A mark is a ledger line of kind 'outcome' with ids only.
import { LEDGER_VERSION } from './usage-ledger.mjs';

export const OUTCOMES = Object.freeze(['accepted', 'rework', 'discarded']);

export function outcomeLine({ outcome, run = null, session = null, by, at = Date.now() }) {
  if (!OUTCOMES.includes(outcome) || (!run && !session)) return null;
  return { v: LEDGER_VERSION, kind: 'outcome', at, outcome, by, ...(run ? { run: String(run).slice(0, 40) } : {}), ...(session ? { session: String(session).slice(0, 64) } : {}) };
}

// The difference between two states of the backlog, as marks for the runs it is about.
export function backlogOutcomes(before = [], after = []) {
  const old = new Map(before.map((x) => [x.id, x])), out = [];
  for (const item of after) {
    const was = old.get(item.id), run = was?.run?.id;
    if (!run) continue;
    const same = item.run?.id === run;
    const verdict = item.review?.status;
    if (same && verdict !== was.review?.status && ['accepted', 'rejected'].includes(verdict)) out.push({ run, outcome: verdict === 'accepted' ? 'accepted' : 'discarded' });
    else if (item.status === 'cancelled' && was.status !== 'cancelled') out.push({ run, outcome: 'discarded' });
    // Goes back to the queue: rework only if a result was there and was refused. A lost or restarted session is neither.
    else if (!same && item.status === 'todo' && was.status === 'blocked' &&
      (['mismatch', 'unverified'].includes(was.result?.status) || was.review?.status === 'rejected')) out.push({ run, outcome: 'rework' });
  }
  return out;
}

// works: Map from groupWorks(), each with sessions, runIds, start, end, stopped. records: the ledger lines, marks included.
// -> Map(work key -> outcome); a work that is not there is unknown.
export function resolveOutcomes(works, records) {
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
  // A mark on a session covers what it did since the previous mark; a second mark with no work in between corrects the first.
  for (const [session, list] of bySession) {
    const own = marks.filter((m) => m.session === session);
    if (!own.length) continue;
    let from = -Infinity, covered = [];
    for (const m of own) {
      const fresh = list.filter((w) => w.start > from && w.start <= m.at && out.get(w.key) !== 'rework');
      if (fresh.length) covered = fresh;
      for (const w of covered) out.set(w.key, m.outcome);
      from = m.at;
    }
  }
  return out;
}
