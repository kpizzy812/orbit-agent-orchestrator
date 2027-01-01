// What became of a finished work, marked without asking anybody, and only when there is nothing to guess:
//   - the commit a session reported reached the default branch -> accepted;
//   - the owner's short verdict ("good", "redo it") in the session's own topic, or as a Telegram reply to the message the
//     orchestrator wrote about exactly this report -> accepted or rework.
// Everything else is left to the orchestrator: its report carries a ready orchestra_usage call. A mark names one run by its
// task id, so it never covers other work of the same session. Rows live in state.orchestra.works, ids and hashes only.
import { LOCALES, data } from '../i18n.mjs';

const MINUTE = 60_000, DAY = 24 * 60 * MINUTE;
const KEEP = 150, KEEP_MS = 14 * DAY, CHECK = 5 * MINUTE, WORD_MS = DAY, VERDICT_MAX = 300;

const ACCEPT = /^(?:good|great|perfect|excellent|accepted|looks good|lgtm|all good|well done|i like it)[\s.!)]*$/iu;
const REWORK = /^(?:redo|rework|remake|do it over|needs? (?:a )?rework)(?![\p{L}\p{N}])/iu;
const matches = (key, own, text) => own.test(text) || LOCALES.some(lang => lang !== 'en' && data(`marks.${key}`, /(?!)/u, { ORBIT_LANG: lang }).test(text));
// 'accepted' | 'rework' | null. A yes with anything after it ("good, but ...") is not a verdict.
export function verdictOf(text) {
  const said = String(text ?? '').normalize('NFKC').trim();
  if (!said || said.length > VERDICT_MAX || said.includes('?')) return null;
  return matches('accept', ACCEPT, said) ? 'accepted' : matches('rework', REWORK, said) ? 'rework' : null;
}
// Telegram returns a reply without its markup: compare letters and digits only.
const plain = text => String(text ?? '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '').slice(0, 200);

// true: the default branch holds this commit, false: not yet, null: no such commit here. run(args): git in the project's repository.
export async function inDefaultBranch(run, commit) {
  if (!/^[a-f0-9]{40,64}$/.test(commit)) return null;
  try { await run(['cat-file', '-e', `${commit}^{commit}`]); } catch { return null; }
  for (const base of ['refs/remotes/origin/main', 'refs/heads/main', 'refs/remotes/origin/master', 'refs/heads/master']) {
    try { await run(['merge-base', '--is-ancestor', commit, base]); return true; } catch {}
  }
  return false;
}

// mark(taskId, outcome, by) -> true when the run is in the usage journal. merged(project, commit) -> true, false or null (unknown).
export function createWorkMarks({ s, now, save, mark = null, merged = null, log = () => {} }) {
  const rows = () => (s.works ||= []);
  const set = (row, outcome, by) => {
    if (row.outcome === outcome || !mark?.(row.task, outcome, by)) return false;
    Object.assign(row, { outcome, by });
    log('work_mark', by, `${outcome}:${row.session}`);
    save();
    return true;
  };
  // A worker finished. deliveryId: its report goes to the orchestrator under this id.
  async function finished({ task, session, project, commit = null, deliveryId = null }) {
    if (!mark || !task || !session || !project) return;
    const row = { task: String(task), session, project, at: now(), ...(deliveryId ? { delivery: deliveryId } : {}) };
    s.works = [...rows().filter(x => x.task !== row.task && now() - x.at < KEEP_MS), row].slice(-KEEP);
    // A commit that is already in the default branch says nothing about whose work it is.
    if (commit && merged && await merged(project, commit).catch(() => null) === false) row.commit = commit;
    save();
  }
  // The orchestrator wrote to the owner in the turn of this report.
  function told(deliveryId, text) {
    const row = deliveryId && rows().find(x => x.delivery === deliveryId);
    if (row && plain(text).length >= 12) { row.said = plain(text); save(); }
  }
  // word: { at, text, replyTo, replyText } recorded by the bot. session: the topic's own one, null in the orchestrator's chat.
  function ownerSaid(word, { session = null, leader = false } = {}) {
    const outcome = verdictOf(word?.text);
    if (!outcome) return false;
    const recent = rows().filter(x => x.at <= word.at && word.at - x.at < WORD_MS);
    let row = null;
    if (leader) {
      const quoted = plain(word.replyText);
      const hits = quoted.length >= 12 ? recent.filter(x => x.said && (x.said === quoted || x.said.startsWith(quoted) || quoted.startsWith(x.said))) : [];
      row = hits.length === 1 ? hits[0] : null;
    } else if (session && !word.replyTo) row = recent.findLast(x => x.session === session) || null;
    return row ? set(row, outcome, 'owner') : false;
  }
  // The orchestrator judged the session itself: its word stands, a later merge does not turn a rework into an accepted run.
  function judged(session, outcome) {
    for (const row of rows()) if (row.session === session && !row.outcome) Object.assign(row, { outcome, by: 'orchestrator' });
    save();
  }
  let checkedAt = 0, checking = false;
  async function tick() {
    if (!merged || checking || now() - checkedAt < CHECK) return;
    checking = true;
    checkedAt = now();
    try {
      for (const row of rows().filter(x => x.commit && !x.outcome && now() - x.at < KEEP_MS)) {
        // Two sessions that reported the same commit: whose work was taken is not known.
        if (rows().some(x => x !== row && x.commit === row.commit && x.project === row.project && x.session !== row.session)) continue;
        if (await merged(row.project, row.commit).catch(() => null) === true) set(row, 'accepted', 'merge');
      }
    } finally { checking = false; }
  }
  return { finished, told, ownerSaid, judged, tick };
}
