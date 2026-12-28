// What became of a result: the owner took it, sent it back or threw it away. One field for everybody who needs to know:
// `outcomes` of a backlog row (state.orchestra.autonomy.items[]), newest last. The acceptance feed and the review cards
// write it, usage accounting only reads it.
export const OUTCOMES = Object.freeze(['accepted', 'rework', 'discarded']);
const KEEP = 20;

// fields: { at, commit, session, taskId, reason }; what is missing is taken from the row itself.
export function markOutcome(item, status, fields = {}) {
  if (!OUTCOMES.includes(status)) throw new Error(`Unknown outcome: ${status}`);
  const entry = { status, at: fields.at ?? Date.now(), commit: fields.commit ?? item.result?.commit ?? null,
    session: fields.session ?? item.run?.session ?? null, taskId: fields.taskId ?? item.run?.taskId ?? null, ...(fields.reason ? { reason: String(fields.reason).slice(0, 1000) } : {}) };
  item.outcomes = [...(item.outcomes || []), entry].slice(-KEEP);
  return entry;
}

// Rows reviewed before the field existed carry only the status of their review card.
const OLD = { accepted: 'accepted', rejected: 'discarded' };
export function outcomeOf(item) {
  const last = item?.outcomes?.at(-1);
  if (last) return last;
  const status = OLD[item?.review?.status];
  return status ? { status, at: item.review.at, commit: item.result?.commit ?? null, session: item.run?.session ?? null, taskId: item.run?.taskId ?? null } : null;
}

// Every mark there is, oldest first. s: state.orchestra.
export function outcomeRows(s) {
  return (s?.autonomy?.items || []).flatMap(item => {
    const marks = item.outcomes?.length ? item.outcomes : [outcomeOf(item)].filter(Boolean);
    return marks.map(mark => ({ itemId: item.id, project: item.project, branch: item.result?.branch ?? item.run?.branch ?? null, agent: item.run?.agent ?? null, ...mark }));
  }).sort((a, b) => a.at - b.at);
}
