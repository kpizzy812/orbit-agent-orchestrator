// "What is left after a restart": a compact log of queue events at bot start.
// Stores only the id, time, chat and a safe project name, never message text.
// Starts and retries nothing: it only records and displays.
import { t } from '../i18n.mjs';
const KEEP_MS = 7 * 24 * 3600 * 1000;
const MAX_ENTRIES = 50;

export function safeProject(key) {
  const base = String(key ?? '').split(/[\\/]/).filter(Boolean).pop() || '';
  return Array.from(base.replace(/[^\p{L}\p{N} ._-]/gu, '')).slice(0, 40).join('') || t('project');
}

const entryKey = (task) => `${task.chatId ?? 0}:${task.id}`;

function prune(log, now) {
  const rows = Object.entries(log.entries).sort((a, b) => (b[1].at || 0) - (a[1].at || 0));
  log.entries = Object.fromEntries(rows.filter(([, e], i) => i < MAX_ENTRIES && now - (e.at || 0) < KEEP_MS));
}

export function restartLog(raw) {
  const log = raw && typeof raw === 'object' ? raw : {};
  if (!log.entries || typeof log.entries !== 'object') log.entries = {};
  if (!Number.isSafeInteger(log.boots)) log.boots = 0;
  return log;
}

// Call once at startup, before tasks are restored.
export function recordBoot(raw, jobs, now = Date.now()) {
  const log = restartLog(raw);
  log.boots++;
  log.lastBootAt = now;
  for (const saved of Object.values(jobs || {})) {
    const active = saved?.active;
    if (active?.id != null) {
      const key = entryKey(active);
      const prev = log.entries[key];
      log.entries[key] = {
        id: active.id, chatId: active.chatId ?? 0, threadId: active.threadId ?? 0,
        project: safeProject(active.projectKey), state: 'interrupted',
        interruptedAt: now, restarts: (prev?.restarts || 0) + 1, at: now,
        ...(prev?.firstAt ? { firstAt: prev.firstAt } : { firstAt: now }),
      };
    }
    for (const task of saved?.queued || []) {
      if (task?.id == null) continue;
      const key = entryKey(task);
      if (log.entries[key]) { log.entries[key].at = now; continue; } // second restart: no duplicate
      log.entries[key] = {
        id: task.id, chatId: task.chatId ?? 0, threadId: task.threadId ?? 0,
        project: safeProject(task.projectKey), state: 'queued', queuedAt: now, restarts: 0, at: now, firstAt: now,
      };
    }
  }
  prune(log, now);
  return log;
}

// mode: 'conversation' (same conversation) | 'restored' (re-run from the description) | 'queue' (taken from the queue)
export function recordResume(raw, task, mode, now = Date.now()) {
  const log = restartLog(raw);
  const entry = log.entries[entryKey(task)];
  if (!entry) return log;
  entry.state = 'resumed';
  entry.mode = mode;
  entry.resumedAt = now;
  entry.at = now;
  return log;
}

// outcome: 'success' | 'stopped' | 'failed'; only on an explicit completion signal, otherwise do not call.
export function recordOutcome(raw, task, outcome, now = Date.now()) {
  const log = restartLog(raw);
  const entry = log.entries[entryKey(task)];
  if (!entry || !['success', 'stopped', 'failed'].includes(outcome)) return log;
  entry.outcome = outcome;
  entry.finishedAt = now;
  entry.at = now;
  return log;
}

const pad = (n) => String(n).padStart(2, '0');
function clock(ms, now) {
  const d = new Date(ms);
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return now - ms > 20 * 3600 * 1000 ? `${pad(d.getDate())}.${pad(d.getMonth() + 1)} ${hm}` : hm;
}

function live(entry, jobs) {
  for (const saved of Object.values(jobs || {})) {
    if (saved?.active?.id === entry.id && (saved.active.chatId ?? 0) === entry.chatId) return 'active';
    if ((saved?.queued || []).some((q) => q?.id === entry.id && (q.chatId ?? 0) === entry.chatId)) return 'queued';
  }
  return null;
}

// Telegram accepts up to 4096 characters (UTF-16); leave headroom for the part counter and service characters.
export const PART_LIMIT = 3500;
const COMPACT_FROM = 15; // with a large log, finished entries use a short line

// Display priority: unresolved (waiting/running/not resumed) before finished.
function describe(e, jobs, now, compact) {
  const where = live(e, jobs);
  const name = `${e.project}${e.threadId ? ` #${e.threadId}` : ''}`;
  const times = [];
  let icon; let text; let rank;
  const queued = e.mode === 'queue';
  if (e.state === 'resumed') {
    if (where === 'active') { icon = '▶️'; text = queued ? t('taken from the queue, running') : t('resumed, running'); rank = 1; }
    else if (e.outcome === 'success') { icon = '✅'; text = queued ? t('taken from the queue and finished successfully') : t('resumed and finished successfully'); rank = 5; }
    else if (e.outcome === 'stopped') { icon = '⏹'; text = queued ? t('taken from the queue, then stopped') : t('resumed, then stopped'); rank = 5; }
    else if (e.outcome === 'failed') { icon = '❌'; text = queued ? t('taken from the queue, finished with an error') : t('resumed, finished with an error'); rank = 4; }
    else { icon = '➖'; text = queued ? t('taken from the queue, outcome not confirmed') : t('resumed, outcome not confirmed'); rank = 3; }
    if (e.mode === 'restored') text += ` ${t('(re-run from the description)')}`;
    times.push(t('interrupted {time}', { time: clock(e.interruptedAt ?? e.queuedAt ?? e.firstAt, now) }), t('started {time}', { time: clock(e.resumedAt, now) }));
    if (e.finishedAt && where !== 'active') times.push(t('ended {time}', { time: clock(e.finishedAt, now) }));
  } else if (e.state === 'interrupted') {
    if (where) { icon = '⏳'; text = t('interrupted, not resumed yet'); rank = 0; }
    else { icon = '⚠️'; text = t('not resumed (removed or stopped)'); rank = 2; }
    times.push(t('interrupted {time}', { time: clock(e.interruptedAt, now) }));
  } else {
    if (where) { icon = '🕓'; text = t('waiting in the queue'); rank = 0; }
    else { icon = '➖'; text = t('was queued, then removed or processed'); rank = 3; }
    times.push(t('since {time}', { time: clock(e.queuedAt, now) }));
  }
  if (e.restarts > 1) text += `, ${t('interrupted {n} times in a row', { n: e.restarts })}`;
  const line = compact && rank >= 3
    ? `${icon} ${name} · ${times.at(-1)}`
    : `${icon} ${name} — ${text} · ${times.join(', ')}`;
  return { rank, icon, at: e.at || 0, line, unresolved: rank <= 2 };
}

// A line is never longer than a part: cut by code points, not UTF-16.
function fit(line, limit) {
  if (line.length <= limit) return line;
  return `${Array.from(line).reduce((acc, ch) => (acc.length + ch.length <= limit - 1 ? acc + ch : acc), '')}…`;
}

// Parts to send: whole lines, unresolved first, nothing hidden. chatId limits the log to one chat.
// Scope of the report and counters. The global overview (chatId=null) is only for the authorized owner's private chat
// in administrator mode or a personal bot; in groups and forums it is strictly the current topic or chat.
export function restartScope({ chatType, chatId, threadId = 0, ownerId, ownerMode = false } = {}) {
  if (chatType === 'private' && ownerMode === true && Number.isSafeInteger(ownerId) && chatId === ownerId) {
    return { chatId: null, threadId: undefined, label: t('all chats (owner overview in private)') };
  }
  if (threadId) return { chatId, threadId, label: t('this topic only') };
  return { chatId, threadId: 0, label: chatType === 'private' ? t('this chat') : t('the general discussion of this chat only') };
}

const inScope = (item, { chatId = null, threadId } = {}) =>
  (chatId == null || item?.chatId === chatId) && (threadId === undefined || (item?.threadId ?? 0) === threadId);

// Awaited events in the same scope as the report.
export function countWatches(watches, scope) {
  return Object.values(watches || {}).filter((w) => inScope(w, scope)).length;
}

export function restartReportParts(raw, jobs, { chatId = null, threadId, scopeLabel = null, watches = 0, now = Date.now(), limit = PART_LIMIT } = {}) {
  const log = restartLog(raw);
  const rows = Object.values(log.entries).filter((e) => inScope(e, { chatId, threadId }));
  const scopeLine = scopeLabel ? t('Scope: {scope}', { scope: scopeLabel }) : null;
  if (!rows.length) return [[...(scopeLine ? [scopeLine] : []), t('No entries after the restart: there were no interrupted or waiting tasks.')].join('\n')];
  const compact = rows.length > COMPACT_FROM;
  const items = rows.map((e) => describe(e, jobs, now, compact)).sort((a, b) => a.rank - b.rank || b.at - a.at);
  const open = items.filter((i) => i.unresolved).length;
  const head = t('🔄 After the restart (restarts with entries: {boots})', { boots: log.boots });
  const summary = rows.length > 8 ? t('Entries: {total}, need attention: {open}. Unresolved ones come first.', { total: rows.length, open }) : null;
  const footer = [...(watches > 0 ? [`${t('⏰ Waiting for an external event: {count}', { count: watches })}${chatId == null ? t(' in all chats; list: /watches in the relevant topic') : ' (/watches)'}`] : []), t('No automatic retries: the decision is yours.')];
  const reserve = 24; // room for "(part i/n)"
  const budget = Math.max(200, limit - reserve);
  const lines = [head, ...(scopeLine ? [scopeLine] : []), ...(summary ? [summary] : []), ...items.map((i) => fit(i.line, budget)), ...footer.map((l) => fit(l, budget))];
  const parts = [];
  let current = [];
  let size = 0;
  for (const line of lines) {
    if (current.length && size + 1 + line.length > budget) { parts.push(current); current = []; size = 0; }
    current.push(line);
    size += (size ? 1 : 0) + line.length;
  }
  if (current.length) parts.push(current);
  return parts.map((part, i) => (parts.length > 1 ? `${part.join('\n')}\n${t('(part {i}/{n})', { i: i + 1, n: parts.length })}` : part.join('\n')));
}

export function restartReport(raw, jobs, options = {}) {
  return restartReportParts(raw, jobs, options).join('\n');
}
