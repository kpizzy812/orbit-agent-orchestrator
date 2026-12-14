// Pause on an exhausted CLI quota: stores metadata only (no prompt, stderr or secrets).
// Continuing is manual only, as a new task in the same conversation; no auto-retry and no provider switch.
import { t, data } from '../i18n.mjs';
const QUOTA = /(usage|rate|quota)[ _-]*(limit|exceeded|exhausted)|quota[^\n]{0,40}(exceeded|exhausted|reached)|(exceeded|exhausted|reached)[^\n]{0,40}quota|out of (credits|usage|quota)|RESOURCE_EXHAUSTED|insufficient[_ ]quota|limit reached|\b429\b[^\n]{0,60}(too many|limit|quota)/i;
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

export function recordQuotaPause(state, task, { convId, resetHint = null, project, now = Date.now(), id = `${task.chatId}-${task.id}` }) {
  const all = quotaPauses(state);
  for (const [key, p] of Object.entries(all)) { // one waiting pause per queue
    if (p.jobKey === task.jobKey && p.status === 'waiting') delete all[key];
    else if (now - p.at > KEEP_MS) delete all[key];
  }
  all[id] = {
    id, status: 'waiting', at: now, chatId: task.chatId, threadId: task.threadId ?? 0, jobKey: task.jobKey,
    projectKey: task.projectKey, workdir: task.workdir ?? null, agentId: task.agentId, convId: convId || null,
    project, resetHint,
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
export async function continueQuota(state, id, ctx, isForumChat, saveState, enqueueTask, answer) {
  const { pause: p, error } = claimQuotaPause(state, id, ctx.chatId, ctx.threadId);
  if (error) return answer(error === 'used' ? t('Retry blocked') : t('Pause unavailable'));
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
    return answer(t('Task not accepted. You can retry manually.'));
  }
  if (!result?.taskId) return answer(t('Task acceptance not confirmed. Retry blocked.'));
  p.status = 'continued';
  p.continuedAt = Date.now();
  saveState(state);
  return answer(result.queued ? t('Continuation queued') : t('Continuing'));
}

export function quotaMessage(p) {
  const when = p.resetHint ? ` ${t('Reset, per the CLI: {hint}.', { hint: p.resetHint })}` : '';
  return `${t('⏸ CLI limit exhausted — the task is paused ({project}).', { project: p.project })}${when}\n${t('There is no auto-retry or provider switch. After the limit resets, press the button: I will continue in the same conversation as a new task and ask again for operations that need confirmation.')}`;
}
