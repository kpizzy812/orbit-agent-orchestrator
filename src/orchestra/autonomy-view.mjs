import { t } from '../i18n.mjs';
import { shiftLines } from './shift-view.mjs';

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
  if (d.proposals) lines.push('', t('💡 New proposals: {count} · /orchestrator autonomy proposals', { count: d.proposals }));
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

export function proposalLines(items) {
  if (!items.length) return [t('No proposals or owner items.')];
  return [t('Proposals from reports and items that need you. Accept: /orchestrator autonomy accept <id> · drop: /orchestrator autonomy dismiss <id>'),
    ...items.map(x => `${x.id.slice(0, 8)} · ${x.project} · ${x.triage === 'owner' ? `${t('needs you')}${x.guard ? ` (${guardLabel(x.guard)})` : ''}` : t('proposal')}${x.seen > 1 ? ` · ${x.seen}x` : ''}\n   ${one(x.title, 120)}\n   ${one(x.brief, 300)}`)];
}
