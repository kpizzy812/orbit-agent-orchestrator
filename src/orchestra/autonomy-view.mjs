import { t } from '../i18n.mjs';
import { shiftLines } from './shift-view.mjs';
import { cutText } from './intake.mjs';

// Owner-facing text for autonomy: the morning digest, /orchestrator autonomy status, log, goals and proposals.
// Pure functions over data returned by autonomy.mjs; HTML-escaped where the caller sends parse_mode HTML.
export const escapeHtml = text => String(text ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
export const one = (text, n = 140) => String(text ?? '').replace(/\s+/gu, ' ').trim().slice(0, n);
export const guardLabel = category => ({ deploy: t('deploy or publish'), money: t('money'), deletion: t('deletion'), credentials: t('credentials'), outreach: t('messages to people') })[category] || category;
export const reasonLabel = reason => ({ mismatch: t('evidence mismatch'), unverified: t('result not verified'), missing_run: t('session not found'),
  dispatch_unconfirmed: t('queue did not confirm'), stale: t('branch changed'), rejected: t('rejected'), failed: t('failed'),
  stuck: t('went silent twice, stopped'), start_failed: t('could not start'), stopped: t('stopped'), returned: t('back in the queue'), blocked: t('blocked') })[reason] || reason;

// Keeps whole lines within a character budget (Telegram allows 4096 per message; the review rows need the rest).
export function clampLines(lines, max) {
  const out = [];
  let used = 0;
  for (const line of lines) {
    if (used + line.length + 1 > max) { out.push('…'); break; }
    out.push(line);
    used += line.length + 1;
  }
  return out;
}

// HTML lines for the digest header of a review card (or a plain digest message without ready branches).
export function digestLines(d, max) {
  if (d.shift) return shiftLines(d.shift, max);
  if (d.day) return escapeHtml(d.day).split('\n'); // the evening line (day-summary.mjs)
  const lines = [t('🌙 <b>Night {key}</b> · ORBIT runs: {runs}', { key: escapeHtml(d.key), runs: d.runs ?? 0 })];
  if (d.done?.length) {
    lines.push('', t('✅ <b>Done by ORBIT</b> ({count})', { count: d.counts?.done ?? d.done.length }));
    for (const x of d.done) lines.push(`• ${escapeHtml(x.project)} · ${escapeHtml(one(x.title, 100))}${x.result ? ` — ${escapeHtml(one(x.result, 120))}` : ''}`);
  }
  if (d.ready?.length) {
    lines.push('', t('🔀 <b>Ready to accept</b> ({count}): buttons below', { count: d.ready.length }));
    d.ready.forEach((x, i) => lines.push(`${i + 1}. ${escapeHtml(x.project)} · ${escapeHtml(one(x.title, 100))}${x.stat ? ` · <i>${escapeHtml(one(x.stat, 80))}</i>` : ''}`));
  }
  const decide = [];
  for (const x of d.owner || []) decide.push(`• ${escapeHtml(x.project)} · ${escapeHtml(one(x.title, 100))}${x.guard ? ` (${escapeHtml(guardLabel(x.guard))})` : ''}`);
  for (const x of d.blocked || []) decide.push(`• ${escapeHtml(x.project)} · ${escapeHtml(one(x.title, 100))} — ${escapeHtml(reasonLabel(x.reason))}`);
  if (d.held) decide.push(t('• {count} background alert(s) held overnight: /orchestrator autonomy status', { count: d.held }));
  if (d.waiting) decide.push(t('• Approvals waiting: {count} · /orchestrator approvals', { count: d.waiting }));
  if (decide.length) lines.push('', t('❓ <b>Needs your decision</b>'), ...decide.slice(0, 8));
  if (d.proposals) lines.push('', t('💡 Proposals: {count} · /orchestrator autonomy proposals', { count: d.proposals }));
  if (d.usage) lines.push('', `📊 ${escapeHtml(one(d.usage, 280))}`);
  lines.push('', t('Accepting records a review only: nothing is merged, pushed or deployed.'));
  return lines;
}

export function statusLines(info) {
  const mode = { always: t('always'), night: t('night'), manual: t('manual') }[info.schedule] || info.schedule;
  const lines = [info.enabled ? t('Autonomy is on · schedule: {mode}', { mode }) : t('Autonomy is off.')];
  if (info.night) lines.push(t('Night {from}-{to} {tz} · now: {state} · runs tonight: {runs}/{max}', { from: info.night.from, to: info.night.to, tz: info.night.tz, state: info.night.inside ? t('inside') : t('outside'), runs: info.night.runs, max: info.night.maxRuns }));
  const c = info.counts || {};
  lines.push(t('Backlog: {todo} runnable · {proposed} proposals · {owner} need you · {running} running · {ready} ready · {blocked} blocked · {done} done in 7 days',
    { todo: c.todo ?? 0, proposed: c.proposed ?? 0, owner: c.owner ?? 0, running: c.running ?? 0, ready: c.ready ?? 0, blocked: c.blocked ?? 0, done: c.done7d ?? 0 }));
  lines.push(t('Pending decisions: {waiting} · forecasts due: {due}', { waiting: info.waiting?.length ?? 0, due: info.due?.length ?? 0 }));
  if (info.next?.length) {
    lines.push(t('Next up (by expected impact on the project goal):'));
    for (const x of info.next) lines.push(`• ${x.project} · ${one(x.title, 90)} · ${t('score')} ${x.score}`);
  }
  for (const x of (info.backlog || []).filter(x => x.status !== 'todo').slice(0, 5)) {
    lines.push(`${x.project} · ${x.status}${x.stalled ? ' · ' + t('possibly stalled') : ''} · ${one(x.title, 80)}${x.result ? ` (${x.result})` : ''}`);
  }
  lines.push(t('/orchestrator autonomy log | goals | proposals | night | always | manual | off'));
  return lines;
}

export function logLines(entries) {
  if (!entries.length) return [t('ORBIT has not done anything on its own yet.')];
  const kind = { added: t('added'), selected: t('started'), skipped: t('skipped'), guarded: t('needs owner'), intake: t('proposal'), duplicate: t('seen again'),
    retry: t('retry'), ready: t('ready'), blocked: t('blocked'), done: t('done'), digest: t('digest'), accepted: t('accepted'), rejected: t('rejected'),
    goal: t('goal'), expired: t('expired'), schedule: t('schedule'), triage: t('triage') };
  return [t('What ORBIT did on its own, newest first:'), ...entries.map(e => {
    const at = new Date(e.at).toISOString().slice(5, 16).replace('T', ' ');
    return `${at} · ${kind[e.kind] || e.kind}${e.project ? ` · ${e.project}` : ''} · ${one(e.text, 110)}${e.why ? `\n   ${t('why')}: ${one(e.why, 220)}` : ''}`;
  })];
}

export function goalLines(view, issues = []) {
  const fmt = (key, g) => `${key} · ${g.type} · ${one(g.metric, 60)}${g.unit ? ` (${g.unit})` : ''} · ${g.direction === 'down' ? '↓' : '↑'}${g.target} / ${g.horizonDays}d · ${t('weight')} ${g.weight}${g.source ? ` · ${g.source}` : ''}`;
  const lines = [t('Goals (impact is ranked as a share of each goal):'), fmt('*', view.default)];
  for (const [key, g] of Object.entries(view.projects || {})) lines.push(fmt(key, g));
  lines.push(t('Set: /orchestrator autonomy goal <project|*> <growth|revenue|deposits|stability|velocity|content|custom> [target] [weight]'));
  if (issues.length) lines.push(t('Config issues: {issues}', { issues: issues.slice(0, 5).join('; ') }));
  return lines;
}

// One proposal in the owner's words: what it is about, the matter, what is advised. Shared by Telegram and the Mini App.
export function proposalText(x) {
  const mine = x.triage === 'owner';
  const label = mine ? t('Only you can do this') : { decision: t('Needs your decision'), blocked: t('Something is in the way'), not_done: t('Left unfinished') }[x.about] || t('Next step');
  const brief = one(String(x.brief || '').replace(/^(?:next|not_done|decision|blocked): /u, ''), 2000);
  // A long matter is stored cut in the title and whole in the text: show it once, whole.
  const whole = x.title.endsWith('…') && brief.toLowerCase().startsWith(x.title.slice(0, -1).toLowerCase());
  const same = !brief || whole || brief === one(x.title, 2000);
  const advice = x.recommend || (mine ? (x.guard ? t('It involves {what}: ORBIT never does this by itself.', { what: guardLabel(x.guard) }) : t('Do it yourself or close the row.'))
    : { decision: t('If you agree, take it: the work is prepared on a separate branch and shown to you.'), blocked: t('Look at the obstacle first, then take it.') }[x.about]
      || t('Take it: a small step on a separate branch, the result comes to you for review.'));
  return { label, title: whole ? cutText(brief, 400) : x.title, brief: same ? '' : brief, advice };
}

export const PROPOSALS_PER_PAGE = 3;
// The list with its buttons: orch:pp:<page> opens a page, orch:py / orch:pn:<id>:<page> take or drop one row.
export function proposalPage(items, page = 0, notice = '') {
  const pages = Math.max(1, Math.ceil(items.length / PROPOSALS_PER_PAGE));
  const at = Math.min(pages - 1, Math.max(0, Number(page) || 0));
  const head = [...(notice ? [escapeHtml(notice), ''] : []), items.length ? t('💡 <b>Proposals: {n}</b>', { n: items.length }) : t('✨ No proposals are waiting for you.')];
  const rows = [], keyboard = [];
  items.slice(at * PROPOSALS_PER_PAGE, (at + 1) * PROPOSALS_PER_PAGE).forEach((x, i) => {
    const n = at * PROPOSALS_PER_PAGE + i + 1, p = proposalText(x);
    rows.push('', `<b>${n}. ${escapeHtml(x.project)}</b> · ${escapeHtml(p.label)}${x.seen > 1 ? ` · ${t('reported {n} times', { n: x.seen })}` : ''}`, escapeHtml(p.title),
      ...(p.brief ? [`<i>${escapeHtml(one(p.brief, 400))}</i>`] : []), `👉 ${escapeHtml(p.advice)}`);
    keyboard.push(x.triage === 'owner' ? [{ text: t('✓ {n} · Close', { n }), callback_data: `orch:pn:${x.id}:${at}` }]
      : [{ text: t('✅ {n} · Take it', { n }), callback_data: `orch:py:${x.id}:${at}` }, { text: t('✖️ {n} · No', { n }), callback_data: `orch:pn:${x.id}:${at}` }]);
  });
  if (pages > 1) keyboard.push([{ text: '◀', callback_data: `orch:pp:${(at + pages - 1) % pages}` }, { text: `${at + 1}/${pages}`, callback_data: `orch:pp:${at}` }, { text: '▶', callback_data: `orch:pp:${(at + 1) % pages}` }]);
  return { text: [...head, ...rows].join('\n'), reply_markup: { inline_keyboard: keyboard } };
}
