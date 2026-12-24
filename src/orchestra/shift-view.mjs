import { t } from '../i18n.mjs';
import { clampLines, escapeHtml, guardLabel, one, reasonLabel } from './autonomy-view.mjs';

// The summary of a night shift and the texts of its screen. Pure functions over the data of night-shift.mjs.
const JSON_MAX = 7500; // an approval record keeps a digest of up to 8000 characters
const clock = (at, tz) => new Intl.DateTimeFormat('en-GB', { timeZone: tz || 'UTC', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(at));
export { clock };

export function shiftReport({ record: x, items, stats = new Map(), offered = [], after = {}, now, tz, owner = [], proposals = 0, left = 0, waiting = 0 }) {
  const groups = new Map();
  const group = key => groups.get(key) || groups.set(key, { project: key, done: [], ready: [], problems: [], running: [], other: [] }).get(key);
  const title = i => one(i.title, 90);
  for (const i of items) {
    const g = group(i.project);
    if (i.status === 'done') g.done.push({ title: title(i), result: one(i.result?.answer, 110) });
    else if (i.status === 'ready') g.ready.push({ title: title(i), branch: one(i.result?.branch, 80), stat: one(stats.get(i.id), 60), n: offered.indexOf(i.id) + 1 });
    else if (i.status === 'running') g.running.push(title(i));
    else if (i.status === 'blocked') g.problems.push({ title: title(i), reason: i.result?.status || i.review?.status || 'blocked' });
    else if (i.status === 'todo') g.problems.push({ title: title(i), reason: 'returned' });
  }
  for (const o of x.other || []) group(o.project).other.push({ title: one(o.title, 90), ok: o.ok });
  const projects = [...groups.values()].sort((a, b) => b.ready.length + b.done.length - a.ready.length - a.done.length);
  const sum = key => projects.reduce((n, g) => n + g[key].length, 0);
  const ids = [...new Set([...Object.keys(x.usage || {}), ...Object.keys(after), ...Object.keys(x.runs || {})])];
  const pair = (id, key) => [x.usage?.[id]?.[key] ?? null, after[id]?.[key] ?? null];
  const data = {
    from: clock(x.startedAt, tz), to: clock(Math.min(x.endedAt || x.until, now), tz), starts: x.starts || 0, restarts: x.restarts || 0,
    counts: { done: sum('done'), ready: sum('ready'), problems: sum('problems'), running: sum('running'), other: sum('other') },
    projects, accounts: ids.map(id => ({ id, reserve: Boolean((after[id] || x.usage?.[id])?.reserve), runs: x.runs?.[id] || 0, week: pair(id, 'week'), five: pair(id, 'fiveHour') })),
    owner: owner.slice(0, 5).map(i => ({ project: i.project, title: one(i.title, 90), guard: i.guard || null })), ownerCount: owner.length, waiting, proposals, left, pictures: x.pictures?.length || 0,
  };
  const fits = () => JSON.stringify(data).length <= JSON_MAX;
  // A very full night: the counts stay exact, the details go first.
  const shrink = [g => { for (const i of g.done) i.result = ''; }, g => { for (const i of g.ready) i.stat = ''; },
    ...[8, 5, 3, 1].map(n => g => { for (const key of ['done', 'other', 'problems', 'running', 'ready']) if (g[key].length > n) { g.more = (g.more || 0) + g[key].length - n; g[key].length = n; } })];
  for (const step of shrink) { if (fits()) break; projects.forEach(step); }
  while (!fits() && projects.length > 1) { projects.pop(); data.moreProjects = (data.moreProjects || 0) + 1; }
  return data;
}

const percent = ([from, to]) => from === null && to === null ? t('no reading') : `${from === null ? '?' : `${from}%`} → ${to === null ? '?' : `${to}%`}`;
export function shiftLines(d, max = 3600) {
  const c = d.counts;
  const head = [t('🌙 <b>Night shift {from}–{to}</b>', { from: d.from, to: d.to }),
    t('Done: {done} · branches ready: {ready} · not finished: {problems} · still running: {running}', { done: c.done + c.other, ready: c.ready, problems: c.problems, running: c.running })];
  if (!c.done && !c.ready && !c.other) head.push(d.starts ? t('No finished results this time.') : t('No task was started: there was no accepted work that could run.'));
  const tail = [];
  const decide = [];
  if (c.ready) decide.push(t('• Branches to accept: {count}, buttons below', { count: c.ready }));
  for (const x of d.owner) decide.push(`• ${escapeHtml(x.project)} · ${escapeHtml(x.title)}${x.guard ? ` (${escapeHtml(guardLabel(x.guard))})` : ''}`);
  if (d.ownerCount > d.owner.length) decide.push(t('• and {count} more', { count: d.ownerCount - d.owner.length }));
  if (d.waiting) decide.push(t('• Approvals waiting: {count} · /orchestrator approvals', { count: d.waiting }));
  if (d.proposals) decide.push(t('💡 New proposals: {count} · /orchestrator autonomy proposals', { count: d.proposals }));
  if (decide.length) tail.push('', t('❓ <b>Needs your decision</b>'), ...decide);
  if (d.accounts.length) {
    tail.push('', t('📊 <b>Limits spent</b>'));
    for (const a of d.accounts.slice(0, 6)) tail.push(t('• {account}: week {week}, 5 hours {five}, runs {runs}', { account: escapeHtml(a.id) + (a.reserve ? t(' (reserve)') : ''), week: percent(a.week), five: percent(a.five), runs: a.runs }));
  }
  tail.push('');
  if (d.restarts) tail.push(t('Restarted after going silent: {count}', { count: d.restarts }));
  if (d.left) tail.push(t('Accepted work still waiting: {count}', { count: d.left }));
  if (d.pictures) tail.push(t('Pictures: {count}, in the next messages', { count: d.pictures }));
  tail.push(t('Accepting records a review only: nothing is merged, pushed or deployed.'));
  const body = [];
  for (const g of d.projects) {
    body.push('', `📁 <b>${escapeHtml(g.project)}</b>`);
    for (const x of g.ready) body.push(`🔀 ${x.n ? `<b>${x.n}.</b> ` : ''}${escapeHtml(x.title)} · <code>${escapeHtml(x.branch)}</code>${x.stat ? ` · <i>${escapeHtml(x.stat)}</i>` : ''}`);
    for (const x of g.done) body.push(`✅ ${escapeHtml(x.title)}${x.result ? ` — ${escapeHtml(x.result)}` : ''}`);
    for (const x of g.other) body.push(`${x.ok ? '✅' : '⚠️'} ${escapeHtml(x.title)}`);
    for (const x of g.problems) body.push(`⚠️ ${escapeHtml(x.title)} — ${escapeHtml(reasonLabel(x.reason))}`);
    for (const x of g.running) body.push(`⏳ ${escapeHtml(x)}`);
    if (g.more) body.push(t('… and {count} more', { count: g.more }));
  }
  if (d.moreProjects) body.push(t('… and {count} more projects', { count: d.moreProjects }));
  const size = lines => lines.reduce((n, line) => n + line.length + 1, 0);
  return [...head, ...clampLines(body, Math.max(200, max - size(head) - size(tail) - 2)), ...tail];
}

export const holdText = (h, tz) => {
  const label = { memory: t('the server is short of memory'), disk: t('the server is short of disk space'), heavy: t('all slots for heavy tasks are busy'), pace: t('the accounts are at the pace of their limits'),
    limits: t('all allowed accounts are at their limit'), executors: t('no executor is free for the remaining tasks'), empty: t('no accepted work is left'), failing: t('several tasks in a row failed') }[h.reason];
  if (!label) return h.reason; // the text of a disk check and the like
  return h.until ? t('{reason}, until {time}', { reason: label, time: clock(h.until, tz) }) : label;
};
export function shiftStatusLines(v, tz) {
  const lines = [];
  if (!v?.active) lines.push(t('The night shift is off.'));
  else {
    lines.push(t('🌙 The night shift works until {until} ({tz})', { until: clock(v.until, tz), tz }),
      t('At least {floor} sessions at once, up to {max}. Working now: {working}.', { floor: v.floor, max: v.max, working: v.working }),
      t('Projects: {projects}', { projects: v.projects ? v.projects.join(', ') : t('all') }),
      t('Started {starts} · done {done} · ready {ready} · running {running} · not finished {blocked}', { starts: v.starts, done: v.done, ready: v.ready, running: v.running, blocked: v.blocked }));
    if (v.hold) lines.push(t('Nothing new is started right now: {reason}', { reason: holdText(v.hold, tz) }));
  }
  if (v?.reserve) lines.push(v.reserve.until ? t('🔑 Tasks of the shift may use the reserve account {account} until {until}. Then everything returns to the ordinary one by itself.', { account: v.reserve.account, until: clock(v.reserve.until, tz) })
    : t('🔑 The reserve account {account} is not used by the shift.', { account: v.reserve.account }));
  return lines;
}
