// Pause on an exhausted CLI quota: stores metadata only (no prompt, stderr or secrets).
// Continuing is a button press, as a new task in the same conversation; no provider switch.
import { t, data, locale } from '../i18n.mjs';
const QUOTA = /\b(?:hit|reached|exceeded) (?:your|the|our)\b[^\n]{0,40}\blimit\b|\b(?:5|five)[- ]hour limit\b|\b(?:weekly|opus|sonnet) limit\b|(usage|rate|quota)[ _-]*(limit|exceeded|exhausted)|quota[^\n]{0,40}(exceeded|exhausted|reached)|(exceeded|exhausted|reached)[^\n]{0,40}quota|out of (credits|usage|quota)|RESOURCE_EXHAUSTED|insufficient[_ ]quota|limit reached|\b429\b[^\n]{0,60}(too many|limit|quota)/i;
const KEEP_MS = 3 * 24 * 3600 * 1000;
const MAX_PAUSES = 20;
export const continuePrompt = () => t('The CLI limit has been reset. Continue the interrupted work in this conversation: first check the current state of the files and do not repeat what is already done. Do not re-run operations that need confirmation and do not treat old approvals as still valid: ask for confirmation again.');
export const CONTINUE_PROMPT = continuePrompt();

// Only for a non-zero exit code: ordinary errors are not treated as a quota.
export function detectQuota(exitCode, stderr = '', text = '', now = Date.now()) {
  if (!(typeof exitCode === 'number' && exitCode !== 0)) return null;
  const source = `${stderr}\n${text}`.slice(-4000);
  if (!QUOTA.test(source)) return null;
  const extraUnits = data('quota.resetExtraUnits', '');
  const reset = source.match(new RegExp(`(?:resets?|try again|retry)[^\\n]{0,20}?\\b(?:in|at|after)\\s+((?:[0-9][0-9:.]*\\s?(?:a\\.?m\\.?|p\\.?m\\.?|seconds?|minutes?|hours?|days?|[smhd]${extraUnits})?\\s?)+(?:UTC|GMT)?)`, 'i'));
  const until = parseResetAt(source, now);
  const hint = until ? formatReset(until, now)
    : reset ? reset[1].replace(/[^\p{L}\p{N}: .]/gu, '').trim().slice(0, 40) : null;
  return { resetHint: hint, until };
}

// The full duration instead of a truncated "53h": "in 53h 34m 40s (until 15.12 17:34 UTC)".
export function formatReset(until, now = Date.now()) {
  const total = Math.max(0, Math.round((until - now) / 1000));
  const [uh, um, us] = data('quota.units', ['h', 'm', 's']);
  const parts = [[Math.floor(total / 86400) * 24 + Math.floor(total % 86400 / 3600), uh], [Math.floor(total % 3600 / 60), um], [total % 60, us]];
  const text = parts.filter(([n], i) => n || (i === 2 && total === 0)).map(([n, u]) => `${n}${u}`).join(' ') || `0${us}`;
  const d = new Date(until);
  const p2 = (n) => String(n).padStart(2, '0');
  return t('in {text} (until {date} UTC)', { text, date: `${p2(d.getUTCDate())}.${p2(d.getUTCMonth() + 1)} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}` });
}

const HOLD_MAX_MS = 7 * 24 * 3600 * 1000;
const UNIT_MS = { s: 1e3, m: 6e4, h: 36e5, d: 864e5 };
const unitOf = (u) => (/^(?:s|sec|secs|seconds?)$/i.test(u) ? 's' : /^(?:m|min|mins|minutes?)$/i.test(u) ? 'm'
  : /^(?:h|hr|hrs|hours?)$/i.test(u) ? 'h' : /^(?:d|days?)$/i.test(u) ? 'd' : null);


// Human CLI format: "resets 12:30am (Europe/Berlin)", "resets at 3 PM (UTC)", "resets Dec 16, 3am (Europe/Berlin)",
// "resets Mon 9am (UTC)" (weekly limit), "resets 16:20 (Europe/Berlin)" (24-hour clock needs minutes).
// A zone is required (IANA or UTC/GMT/Z); without one the time is not guessed.
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const HUMAN_RESET = /\bresets?\b(?:\s+at)?\s+(?:(?:on\s+)?(?:(?<mon>[A-Za-z]{3,9})\.?\s+(?<day>\d{1,2})(?:st|nd|rd|th)?|(?<wd>mon|tue|wed|thu|fri|sat|sun)[a-z]*\.?),?\s+(?:at\s+)?)?(?<h>\d{1,2})(?::(?<mi>\d\d))?\s*(?:(?<ap>[ap])\.?m\.?)?\s*\(\s*(?<tz>[A-Za-z][A-Za-z0-9_+\-\/]{0,40})\s*\)/i;

function zoneParts(ms, zone) {
  const parts = {};
  for (const { type, value } of new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric',
    day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }).formatToParts(new Date(ms))) parts[type] = Number(value);
  return parts;
}
const zoneOffset = (ms, zone) => { const q = zoneParts(ms, zone); return Date.UTC(q.year, q.month - 1, q.day, q.hour % 24, q.minute, q.second) - Math.floor(ms / 1000) * 1000; };

// Zone-local time -> UTC (two iterations cover a daylight-saving change).
function zonedToUtc(y, mo, d, h, mi, zone) {
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  let at = guess - zoneOffset(guess, zone);
  at = guess - zoneOffset(at, zone);
  const q = zoneParts(at, zone);
  return q.year === y && q.month === mo && q.day === d && q.hour === h && q.minute === mi ? at : null; // nonexistent local time
}

export function parseHumanReset(text, now = Date.now()) {
  const m = String(text).match(HUMAN_RESET);
  if (!m) return null;
  const g = m.groups;
  let hour = Number(g.h);
  const minute = Number(g.mi || 0);
  if (minute > 59) return null;
  if (g.ap) {
    if (hour < 1 || hour > 12) return null;
    hour = hour % 12 + (g.ap.toLowerCase() === 'p' ? 12 : 0);
  } else if (g.mi === undefined || hour > 23) return null; // a bare "5 (UTC)" is not a time
  const zone = /^(?:z|utc|gmt)$/i.test(g.tz) ? 'UTC' : g.tz;
  try {
    const today = zoneParts(now, zone);
    if (g.mon) {
      const mo = MONTHS.indexOf(g.mon.slice(0, 3).toLowerCase()) + 1;
      const day = Number(g.day);
      if (!mo || day < 1 || day > 31) return null;
      for (const year of [today.year, today.year + 1]) {
        const at = zonedToUtc(year, mo, day, hour, minute, zone);
        if (at != null && at > now) return at;
      }
      return null;
    }
    const wanted = g.wd ? WEEKDAYS.indexOf(g.wd.toLowerCase()) : -1;
    for (let add = 0; add < 9; add++) { // today, otherwise the nearest future occurrence (of the weekday, if one is named)
      const d = new Date(Date.UTC(today.year, today.month - 1, today.day + add));
      if (wanted >= 0 && d.getUTCDay() !== wanted) continue;
      const at = zonedToUtc(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), hour, minute, zone);
      if (at != null && at > now) return at;
    }
  } catch { /* unknown zone */ }
  return null;
}

// The reset time only if it is unambiguous: ISO with a zone, epoch, "in 2h 30m" or "at 3pm UTC".
// A time without a zone, "tomorrow", weekdays and anything else are not guessed (returns null).
export function parseResetAt(source, now = Date.now()) {
  const text = String(source);
  let at = null;
  let m = text.match(/\b(\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d))/);
  if (m) at = Date.parse(m[1]);
  if (at == null || Number.isNaN(at)) {
    at = null;
    m = text.match(/(?:limit reached\||reset(?:s|_at)?\W{0,6})(\d{10})\b/i);
    if (m) at = Number(m[1]) * 1000;
  }
  if (at == null) {
    m = text.match(/(?:resets?|try again|retry|available again)\b[^\n]{0,20}?\bin\s+((?:\d+(?:\.\d+)?\s*[a-z]+(?:\s*(?:and|,)?\s*)?)+)/i);
    if (m) {
      let total = 0;
      let ok = true;
      for (const [, n, u] of m[1].matchAll(/(\d+(?:\.\d+)?)\s*([a-z]+)/gi)) {
        const unit = unitOf(u);
        if (!unit) { ok = false; break; }
        total += Number(n) * UNIT_MS[unit];
      }
      if (ok && total > 0) at = now + total;
    }
  }
  if (at == null) at = parseHumanReset(text, now);
  if (at == null) {
    m = text.match(/(?:resets?|try again|retry|available again)\b[^\n]{0,20}?\bat\s+(\d{1,2})(?::(\d\d))?\s*(am|pm)?\s*(?:UTC|GMT)\b/i);
    if (m) {
      let hour = Number(m[1]);
      const minute = Number(m[2] || 0);
      const meridiem = m[3]?.toLowerCase();
      if (meridiem) { if (hour < 1 || hour > 12) return null; hour = hour % 12 + (meridiem === 'pm' ? 12 : 0); }
      if (hour > 23 || minute > 59) return null;
      const d = new Date(now);
      at = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), hour, minute);
      if (at <= now) at += 864e5;
    }
  }
  return Number.isFinite(at) && at > now && at - now <= HOLD_MAX_MS ? at : null;
}

// The hold applies only to repeated automatic ticks of this agent; manual runs are not blocked.
export function recordQuotaHold(state, agentId, until, now = Date.now()) {
  if (!agentId || !Number.isSafeInteger(until) || until <= now || until - now > HOLD_MAX_MS) return null;
  if (!state.quotaHolds || typeof state.quotaHolds !== 'object') state.quotaHolds = {};
  state.quotaHolds[agentId] = { until, at: now };
  return state.quotaHolds[agentId];
}

export function quotaHeldUntil(state, agentId, now = Date.now()) {
  const hold = state.quotaHolds?.[agentId];
  if (!hold) return 0;
  if (!(hold.until > now) || hold.until - now > HOLD_MAX_MS) { delete state.quotaHolds[agentId]; return 0; }
  return hold.until;
}

export function clearQuotaHold(state, agentId) {
  if (state.quotaHolds?.[agentId]) { delete state.quotaHolds[agentId]; return true; }
  return false;
}

export function quotaPauses(state) {
  if (!state.quotaPauses || typeof state.quotaPauses !== 'object') state.quotaPauses = {};
  return state.quotaPauses;
}

export function recordQuotaPause(state, task, { convId, resetHint = null, until = null, project, now = Date.now(), id = `${task.chatId}-${task.id}` }) {
  const all = quotaPauses(state);
  for (const [key, p] of Object.entries(all)) { // one waiting pause per queue
    if (p.jobKey === task.jobKey && p.status === 'waiting') delete all[key];
    else if (now - p.at > KEEP_MS) delete all[key];
  }
  all[id] = {
    id, status: 'waiting', at: now, chatId: task.chatId, threadId: task.threadId ?? 0, jobKey: task.jobKey,
    projectKey: task.projectKey, workdir: task.workdir ?? null, agentId: task.agentId, convId: convId || null,
    project, resetHint, until: Number.isSafeInteger(until) && until > now ? until : null,
  };
  for (const key of Object.keys(all).slice(0, Math.max(0, Object.keys(all).length - MAX_PAUSES))) delete all[key];
  return all[id];
}

// Atomically claims the pause: a repeated click, a foreign chat and a pause without a convId do not pass.
export function claimQuotaPause(state, id, chatId, threadId, now = Date.now()) {
  const p = quotaPauses(state)[id];
  if (!p || p.chatId !== chatId || p.threadId !== (threadId ?? 0)) return { error: 'missing' };
  if (p.status !== 'waiting') return { error: 'used' };
  if (now - p.at > KEEP_MS) return { error: 'expired' };
  if (!p.convId) return { error: 'noconv' };
  p.status = 'pending';
  return { pause: p };
}

// A persisted pending claim also blocks replay after a crash. Only a definite
// pre-admission refusal may reopen the button, never a transport/persistence error.
// Returns { text, ok, rejected }; the caller decides how to show the result.
async function resumePause(state, id, ctx, isForumChat, saveState, enqueueTask, now = Date.now()) {
  const { pause: p, error } = claimQuotaPause(state, id, ctx.chatId, ctx.threadId, now);
  if (error) return { text: error === 'used' ? t('Retry blocked') : t('Pause unavailable'), ok: false };
  saveState(state);
  let result;
  try {
    result = await enqueueTask(ctx, {
      quotaContinuation: true, quiet: true, preserveMainConv: true, isForumChat,
      prompt: continuePrompt(), displayTitle: t('Continue after the limit reset'),
      explicitConvId: p.convId, jobKeyOverride: p.jobKey, projectKeyOverride: p.projectKey,
      agentIdOverride: p.agentId, workdirOverride: p.workdir,
    });
  } catch (err) {
    console.error('Quota continuation enqueue failed:', err);
  }
  if (result?.rejected === true) {
    p.status = 'waiting';
    saveState(state);
    return { text: t('Task not accepted. You can retry manually.'), ok: false, rejected: true };
  }
  if (!result?.taskId) return { text: t('Task acceptance not confirmed. Retry blocked.'), ok: false };
  p.status = 'continued';
  p.continuedAt = Date.now();
  delete p.autoAt;
  saveState(state);
  return { text: result.queued ? t('Continuation queued') : t('Continuing'), ok: true };
}

export async function continueQuota(state, id, ctx, isForumChat, saveState, enqueueTask, answer) {
  return answer((await resumePause(state, id, ctx, isForumChat, saveState, enqueueTask)).text);
}

const AUTO_SLACK_MS = 60_000;   // small margin after the announced reset
const AUTO_RETRY_MS = 10 * 60_000;
const AUTO_MAX_TRIES = 3;

// The "Continue when the limit resets" button: schedules an automatic resume at the reset time.
export function scheduleQuotaAutoResume(state, id, chatId, threadId, now = Date.now()) {
  const p = quotaPauses(state)[id];
  if (!p || p.chatId !== chatId || p.threadId !== (threadId ?? 0)) return { error: 'missing' };
  if (p.status !== 'waiting') return { error: 'used' };
  if (now - p.at > KEEP_MS) return { error: 'expired' };
  if (!p.convId) return { error: 'noconv' };
  if (!(p.until > 0)) return { error: 'nountil' };
  p.autoAt = p.until + AUTO_SLACK_MS;
  p.autoTries = 0;
  return { pause: p, at: p.autoAt };
}

export function cancelQuotaAutoResume(state, id, chatId, threadId) {
  const p = quotaPauses(state)[id];
  if (!p || p.chatId !== chatId || p.threadId !== (threadId ?? 0) || p.autoAt == null) return false;
  delete p.autoAt;
  return true;
}

export function dueQuotaAutoResumes(state, now = Date.now()) {
  return Object.values(quotaPauses(state)).filter(p => p.status === 'waiting' && p.autoAt != null && p.autoAt <= now && now - p.at <= KEEP_MS);
}

// Called by the periodic tick: resumes auto-scheduled pauses whose time has come.
// Nothing starts before then; on a refused intake it retries after a delay and, past the retry limit, leaves it to the manual button.
export async function runQuotaAutoResumes(state, deps, now = Date.now()) {
  const { saveState, enqueueTask, notify } = deps;
  const results = [];
  for (const p of dueQuotaAutoResumes(state, now)) {
    const ctx = { chatId: p.chatId, threadId: p.threadId, projectKey: p.projectKey };
    const r = await resumePause(state, p.id, ctx, p.threadId > 0, saveState, enqueueTask, now);
    if (!r.ok && r.rejected) {
      p.autoTries = (p.autoTries || 0) + 1;
      if (p.autoTries >= AUTO_MAX_TRIES) { delete p.autoAt; saveState(state); r.gaveUp = true; }
      else { p.autoAt = now + AUTO_RETRY_MS; saveState(state); }
    }
    else if (!r.ok) { delete p.autoAt; saveState(state); } // not "rejected": must not be retried blindly
    results.push({ id: p.id, ...r });
    try { await notify?.(p, r); } catch (err) { console.error('Quota auto-resume notify failed:', err); }
  }
  return results;
}

const fmtZone = (ms, tz = 'UTC') => new Date(ms).toLocaleString(locale() === 'ru' ? 'ru-RU' : 'en-GB', { timeZone: tz, hour12: false, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

export function quotaMessage(p, tz = 'UTC') {
  const when = p.until ? ` ${t('Reset: {time} ({tz}).', { time: fmtZone(p.until, tz), tz })}` : p.resetHint ? ` ${t('Reset, per the CLI: {hint}.', { hint: p.resetHint })}` : '';
  const tail = p.until
    ? t('There is no auto-retry or provider switch unless you choose one. Press "Continue when the limit resets" and I will resume on my own in the same conversation after the reset (I will ask again for operations that need confirmation), or continue manually.')
    : t('There is no auto-retry or provider switch; the reset time is unknown, so auto-resume is unavailable. After the reset, press the button: I will continue in the same conversation as a new task and ask again for operations that need confirmation.');
  return `${t('⏸ CLI limit exhausted — the task is paused ({project}).', { project: p.project })}${when}\n${tail}`;
}

export function quotaButtons(p) {
  const row = [{ text: t('▶️ Continue now'), callback_data: `qp:${p.id}` }];
  return { inline_keyboard: p.until ? [[{ text: t('⏰ Continue when the limit resets'), callback_data: `qa:${p.id}` }], row] : [row] };
}

export function quotaAutoMessage(p, tz = 'UTC') {
  return t('⏰ Auto-resume scheduled for {time} ({tz}).', { time: fmtZone(p.autoAt, tz), tz });
}
