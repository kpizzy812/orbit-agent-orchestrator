// "Now" as data, shared by the Mini App screen and the Telegram message (inbox.mjs): what runs and on which account,
// what waits in a queue and why, what waits for the owner, what is ready. Reads only; every action keeps its own path.
import { t } from '../i18n.mjs';
import { heavyInUse } from '../orchestra/heavy.mjs';
import { clock as shiftClock, holdText } from '../orchestra/shift-view.mjs';
import { waitingDeferred } from '../orchestra/usage-defer.mjs';

const line = (value, max) => { const text = String(value ?? '').replace(/^↪\s*/u, '').replace(/\s+/gu, ' ').trim(); return text.length > max ? `${text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '').trimEnd()}…` : text; };

// Tasks that have been accepted but do not run, each with one plain reason and, when it is known, the time.
// limits: entries of the subscription-limit queue; queues: Map(jobKey -> tasks) behind a running session.
export function waitingTasks({ orchestra = {}, limits = [], queues = new Map(), disk = [], maxHeavy = 0, remoteHeavy = 0, clock = at => new Date(at).toISOString().slice(11, 16), accountOf = () => null, visible = () => true, now = Date.now() }) {
  const out = [];
  const add = (kind, project, agent, title, reason, extra = {}) => { if (project && visible(project)) out.push({ kind, project, agent, title: line(title, 90) || t('Task'), reason, ...extra }); };
  for (const x of disk) add('disk', x.project, x.agent, x.title, line(x.reason, 160), { conv: x.conv, chatId: x.chatId });
  for (const e of limits) {
    const account = accountOf(e.agentId, e.sub);
    add('limit', e.projectKey, e.agentId, e.title, account ? t('The limit of account {account} is used up until {time}', { account, time: clock(e.until) }) : t('The limit is used up until {time}', { time: clock(e.until) }), { until: e.until, conv: e.convId, chatId: e.chatId, account });
  }
  const heavy = orchestra.heavyQueue || [], busy = Math.max(0, heavyInUse(orchestra.watch, now) - remoteHeavy);
  heavy.forEach((x, i) => add('heavy', x.dest?.project, x.dest?.agent, x.text, maxHeavy
    ? t('Heavy tasks run {max} at a time, {busy} now. Place in line: {n}', { max: maxHeavy, busy, n: i + 1 }) : t('Waits for other heavy tasks. Place in line: {n}', { n: i + 1 }), { conv: x.dest?.id || null }));
  for (const x of orchestra.usageDefer ? waitingDeferred(orchestra) : []) add('window', x.dest.project, x.dest.agent, x.text, t('Not enough of the limit is left for it. Starts at {time}', { time: clock(x.wakeAt) }), { until: x.wakeAt });
  for (const a of orchestra.approvals || []) if (a.status === 'queued') add('folder', a.project, a.agent, a.summary, t('You have confirmed it. Starts when the project folder is free'), { conv: a.target || null });
  for (const list of queues.values()) for (const task of list) {
    if (task.orchestra?.heartbeat || limits.some(e => e.jobKey === task.jobKey)) continue;
    add('turn', task.projectKey, task.agentId, task.displayTitle || task.prompt, t('Waits for the previous task of the same chat'), { conv: task.explicitConvId || null, chatId: task.chatId, taskId: task.id });
  }
  return out;
}

// One line per Claude account: how full its 5-hour window is, or until when it is closed.
export function accountLines({ accounts = [], usageFor = () => null, clock = at => new Date(at).toISOString().slice(11, 16), now = Date.now() }) {
  return accounts.filter(a => !a.disabled).map(a => {
    const window = usageFor(a.id)?.fiveHour, fresh = window && (!window.resetsAt || window.resetsAt > now) && Number.isFinite(window.used);
    const state = a.exhaustedUntil > now ? t('limit until {time}', { time: clock(a.exhaustedUntil) }) : fresh ? t('{n}% used', { n: Math.round(window.used * 100) }) : t('free');
    return { id: a.id, active: a.active || 0, limited: a.exhaustedUntil > now, reserve: Boolean(a.reserve), used: fresh ? window.used : null, state };
  });
}

// The night shift in one line, also when it waits and nothing runs: without it "Now" would look idle.
export function shiftNote(view, tz) {
  if (!view?.active) return '';
  const head = t('🌙 Night shift until {until}. Sessions working: {working}', { until: shiftClock(view.until, tz), working: view.working });
  return view.hold ? `${head}. ${t('Nothing new is started right now: {reason}', { reason: holdText(view.hold, tz) })}` : head;
}
