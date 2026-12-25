// Subscription-limit queue: sessions cut off by "You've hit your 5-hour limit · resets 4:20pm (Europe/Berlin)"
// are remembered on disk and continued by the bot itself after the reset, in waves.
//
// This extends quota-pause.mjs (parsing of the CLI text, reset time with a time zone). The old per-session
// "Continue" button stays for installs that turn the queue off (LIMIT_AUTORESUME=0).
//
// What is stored (state.limitQueue.entries, one per queue address / jobKey): ids and routing only, plus a short
// title of the last task. No prompt, no stderr, no secrets. The paused task itself stays in state.jobs, so a restart
// of the bot loses nothing: recovery re-parks it while the limit lasts.
import { t } from '../i18n.mjs';
import { formatOwnerReset, resolveOwnerTz, toIntlTimeZone } from '../quota-owner-time.mjs';
import { detectQuota } from './quota-pause.mjs';

const MIN = 60_000;
export const LIMIT_DEFAULTS = Object.freeze({
  waveSize: 5,                 // sessions per wave
  wavePauseMs: 15 * MIN,       // pause between waves, so a fresh limit is not burnt in one hour
  slackMs: 90_000,             // after the announced reset (1-2 min)
  fallbackMs: 5 * 60 * MIN + 10 * MIN, // reset time unreadable: 5 hours plus a margin
  transientMs: 10 * MIN,       // a bare 429 / quota error without a reset time: look again soon
  maxAttempts: 6,              // pauses of one session in a row; after that it is an ordinary failure
  maxUtil: 0.9,                // no new wave while the 5-hour window is this full
  maxUtilWeek: 0.97,
  keepResumedMs: 6 * 3600_000,
  keepFailedMs: 24 * 3600_000,
  maxEntries: 200,
  maxTries: 3,                 // refused resumes per entry before it is given up
});
const HOLD_MAX_MS = 7 * 24 * 3600_000;
const PROBE_BACKOFF = [2, 4, 8, 16, 30].map(m => m * MIN);
export const backoffMs = (tries) => PROBE_BACKOFF[Math.min(Math.max(tries, 1), PROBE_BACKOFF.length) - 1];

export const limitContinuePrompt = () => t('The limit has been reset. Continue from where the work broke off: run git status, commit what is done locally and bring the task to a report. Do not push, merge or deploy, and do not treat old approvals as still valid: ask for confirmation again.');

// ---- recognising the limit -------------------------------------------------------------------------------

export function classifyLimit(text) {
  const s = String(text);
  if (/\bopus\b/i.test(s)) return 'opus';
  if (/\bweek(?:ly)?\b|\b7[- ]?day\b|\bseven[- ]day\b/i.test(s)) return 'weekly';
  if (/\b(?:5|five)[- ]?hour\b/i.test(s)) return 'five_hour';
  return 'usage';
}

// The CLI reports the windows itself (rate_limit_event). A window that is not "allowed" gives an exact reset time.
export function rejectedReset(rateLimit, now = Date.now()) {
  if (!rateLimit || typeof rateLimit !== 'object') return null;
  const blocked = (status) => typeof status === 'string' && status && !/^allowed/i.test(status);
  const at = [];
  for (const w of Object.values(rateLimit.unifiedWindows && typeof rateLimit.unifiedWindows === 'object' ? rateLimit.unifiedWindows : {})) {
    if (w && blocked(w.status) && Number.isFinite(w.resetsAt)) at.push(w.resetsAt * 1000);
  }
  if (!at.length && blocked(rateLimit.status) && Number.isFinite(rateLimit.resetsAt)) at.push(rateLimit.resetsAt * 1000);
  const max = Math.max(...at);
  return Number.isFinite(max) && max > now && max - now <= HOLD_MAX_MS ? max : null;
}

// The subscription's own wording. A bare "429 Too Many Requests" or RESOURCE_EXHAUSTED is more often transient.
const SUBSCRIPTION = /\b(?:hit|reached|exceeded)\b[^\n]{0,40}\blimit\b|\blimit reached\b|\busage limit\b|\b(?:5|five)[- ]hour limit\b|\b(?:weekly|opus|sonnet) limit\b/i;

// Returns { kind, until, source: 'event'|'text'|'fallback', resetHint } or null when this is not a limit.
// `text` must be the short final answer only (the caller drops long answers: they merely discuss limits).
export function detectLimit({ exitCode, status = null, stderr = '', text = '', rateLimit = null, now = Date.now(), opts = LIMIT_DEFAULTS }) {
  const code = typeof exitCode === 'number' && exitCode !== 0 ? exitCode : status === 'ERROR' ? 1 : exitCode;
  const quota = detectQuota(code, stderr, text, now);
  if (!quota) return null;
  const fromEvent = rejectedReset(rateLimit, now);
  const subscription = SUBSCRIPTION.test(`${stderr}\n${text}`);
  const until = fromEvent || quota.until || now + (subscription ? opts.fallbackMs : opts.transientMs);
  return { kind: classifyLimit(`${stderr}\n${text}`), until, source: fromEvent ? 'event' : quota.until ? 'text' : 'fallback', resetHint: quota.resetHint };
}

// The CLI's own line about the limit and nothing else: it is never shown or passed on as somebody's words.
export const isLimitLine = (text) => /^(?:You['\u2019]ve (?:hit|reached|exceeded) (?:your|the) [^\n]{0,60}\blimit\b|Claude (?:AI )?usage limit reached)[^\n]{0,160}$/i.test(String(text).trim());

// May the bot run a cut-off turn again by itself, at another account or after the reset? Not an approved operation: it may
// have started. Not a call, Siri or a meeting: nobody waits for that answer any more. Loops start their own next pass.
export function limitRepeatable(task) {
  const m = task.orchestra;
  return !task.loopRun && !(m && (m.voice || m.shortcutId || m.callLane || m.callId || m.meeting || m.superseded || m.ownerApproval));
}

// What the owner and the orchestrator read instead of the CLI line when the turn is not repeated.
export function limitNotice(task, { agent = 'Claude', reset = '' } = {}) {
  if (task.orchestra?.ownerApproval) return reset
    ? t('The approved operation was cut off by the {agent} limit (until {reset}). It is not repeated by itself: part of it may already be done. Check what was done, then ask for a new confirmation.', { agent, reset })
    : t('The approved operation was cut off by the {agent} limit. It is not repeated by itself: part of it may already be done. Check what was done, then ask for a new confirmation.', { agent });
  return reset ? t('{agent} is at its limit until {reset}. This request is not finished: send it again after that.', { agent, reset })
    : t('{agent} is at its limit. This request is not finished: send it again later.', { agent });
}

// A CLI that hit the limit stays alive while its background commands run (a render, a build). They may finish, but not
// for hours: after `waitMs` stop(n) is called with the number still running. Commands that still use the CPU (cpu() reads
// the ticks of the process tree) are left alone until `maxMs`. Nothing running: the CLI is stuck, `idleMs`.
const BUSY_CPU = 0.03; // the share of one core that counts as work
export function createLimitWait({ waitMs, maxMs = waitMs, idleMs = Math.min(waitMs, 5 * MIN), running, cpu = () => null, stop, now = Date.now }) {
  let timer = null, since = 0, idleSince = 0, sample = null, busyAt = 0;
  const sampleMs = Math.min(MIN, waitMs / 4), recentMs = Math.min(5 * MIN, waitMs / 2);
  const measure = at => {
    if (sample && at - sample.at < sampleMs) return;
    const spent = cpu();
    // Fewer ticks than before: a child of the process has ended, so something was going on.
    if (sample && spent !== null && sample.spent !== null && Math.abs(spent - sample.spent) / 100 >= BUSY_CPU * (at - sample.at) / 1000) busyAt = at;
    sample = { spent, at };
  };
  const clear = () => { clearInterval(timer); timer = null; };
  const check = () => {
    const n = running(), at = now();
    idleSince = n ? 0 : idleSince || at;
    if (n) measure(at);
    const busy = Boolean(busyAt) && at - busyAt < recentMs;
    if (n ? at - since < waitMs || (busy && at - since < maxMs) : at - idleSince < idleMs) return;
    clear();
    stop(n);
  };
  return {
    clear, check,
    start() { // a repeated limit answer does not prolong the wait
      if (timer) return;
      since = now(); idleSince = 0; busyAt = 0; sample = null;
      measure(since);
      timer = setInterval(check, Math.max(100, Math.min(5000, idleMs / 4)));
      timer.unref?.();
    },
  };
}

// ---- usage windows ---------------------------------------------------------------------------------------

// Claude stream-json uses fractions (0.98 = 98% used) and epoch seconds, not percent points.
export function usageOf(rateLimit, now = Date.now()) {
  const w = rateLimit?.unifiedWindows;
  const pick = (x) => Number.isFinite(x?.utilization) ? {
    used: Math.min(1, Math.max(0, x.utilization)), resetsAt: Number.isFinite(x.resetsAt) ? x.resetsAt * 1000 : null, at: now,
  } : null;
  const usage = { fiveHour: pick(w?.five_hour), week: pick(w?.seven_day), at: now };
  return usage.fiveHour || usage.week ? usage : null;
}

// Every account has windows of its own: usageBySub keeps the last reading of each, usage is the newest of them all.
export function recordUsage(state, rateLimit, now = Date.now(), sub = null) {
  const usage = usageOf(rateLimit, now);
  if (!usage) return null;
  const q = limitStore(state);
  const previous = usageFor(state, sub);
  usage.sub = sub;
  for (const key of ['fiveHour', 'week']) {
    const old = previous?.[key];
    const at = old?.at ?? previous?.at;
    if (old && (!usage[key] || at > now)) usage[key] = { ...old, at };
  }
  if (previous?.at > now) usage.at = previous.at;
  q.usageBySub[sub || ''] = usage;
  if (!(q.usage?.at > usage.at)) q.usage = usage;
  return usage;
}

export function usageFor(state, sub = null) {
  const q = limitStore(state);
  if (Object.hasOwn(q.usageBySub, sub || '')) return q.usageBySub[sub || ''];
  return q.usage && (q.usage.sub ?? null) === (sub || null) ? q.usage : null; // state written before usageBySub
}

// A reset invalidates the last observation: it does not prove that the new window is at zero.
// Even before reset, other sessions may have used the account since a reading was taken.
const USAGE_MAX_AGE = 60 * MIN;
export function isCurrentUsage(w, now, at = w?.at) {
  return Number.isFinite(w?.used) && w.used >= 0 && w.used <= 1 && Number.isFinite(at) && at <= now
    && now - at < USAGE_MAX_AGE && (!Number.isFinite(w.resetsAt) || w.resetsAt > now);
}

// The margin kept on an account: until when at most `pct` percent is left of its 5-hour or weekly window, else 0.
// Usage only grows inside a window, so an old reading still counts until the reset it names.
export function floorUntil(usage, pct, now = Date.now()) {
  if (!(pct > 0)) return 0;
  let until = 0;
  for (const w of [usage?.fiveHour, usage?.week]) {
    if (!Number.isFinite(w?.used) || w.used < 1 - pct / 100 - 1e-9) continue;
    const end = Number.isFinite(w.resetsAt) ? w.resetsAt : (w.at ?? usage.at) + USAGE_MAX_AGE;
    if (end > now) until = Math.max(until, end);
  }
  return until;
}

// Entries the bot releases itself (the margin of an account, a spent reserve): nothing to probe.
export const keptEntry = (e) => e.source === 'floor' || e.source === 'reserve';

export function usageBlocks(usage, now = Date.now(), opts = LIMIT_DEFAULTS) {
  for (const [field, window, max] of [['fiveHour', 'five_hour', opts.maxUtil], ['week', 'week', opts.maxUtilWeek]]) {
    const w = usage?.[field];
    const at = w?.at ?? usage?.at;
    if (isCurrentUsage(w, now, at) && w.used >= max) return { window, used: w.used, resetsAt: w.resetsAt, at };
  }
  return null;
}

// ---- stored queue ----------------------------------------------------------------------------------------

export function limitStore(state) {
  if (!state.limitQueue || typeof state.limitQueue !== 'object' || Array.isArray(state.limitQueue)) state.limitQueue = {};
  const q = state.limitQueue;
  if (!q.entries || typeof q.entries !== 'object' || Array.isArray(q.entries)) q.entries = {};
  if (!q.probes || typeof q.probes !== 'object' || Array.isArray(q.probes)) q.probes = {};
  if (!q.usageBySub || typeof q.usageBySub !== 'object' || Array.isArray(q.usageBySub)) q.usageBySub = {};
  if (!Number.isFinite(q.nextWaveAt)) q.nextWaveAt = 0;
  if (!Number.isSafeInteger(q.waves) || q.waves < 0) q.waves = 0;
  return q;
}

// 0: the orchestrator, 1: what the owner started himself, 2: everything else (workers, timers).
export function priorityOf(task) {
  const meta = task?.orchestra;
  if (meta?.leader) return 0;
  if (!meta || meta.ownerDirected) return 1;
  return 2;
}

const probeKey = (e) => `${e.agentId}:${e.sub || ''}`;
const readyAtOf = (until, opts = LIMIT_DEFAULTS) => until + opts.slackMs;

export function holdEntry(state, task, { convId = null, until, limitKind = 'usage', source = 'text', sub = null, project = '', kind = 'resume', title = null, now = Date.now(), opts = LIMIT_DEFAULTS }) {
  const q = limitStore(state);
  if (!waitingEntries(state).length) q.episodeAt = now; // a new pause episode: the summary counts from here
  const prior = q.entries[task.jobKey];
  const entry = {
    id: task.jobKey, jobKey: task.jobKey, taskId: task.id, kind, status: 'waiting', priority: priorityOf(task),
    at: prior?.status === 'waiting' ? prior.at : now, attempts: (prior?.attempts || 0) + (prior && kind === 'resume' ? 1 : 0), tries: 0,
    chatId: task.chatId, threadId: task.threadId ?? 0, projectKey: task.projectKey, project, agentId: task.agentId, sub,
    convId, workdir: task.workdir ?? null,
    title: String(title || task.displayTitle || task.prompt || '').replace(/\s+/g, ' ').slice(0, 160),
    limitKind, source, until, readyAt: readyAtOf(until, opts),
  };
  q.entries[task.jobKey] = entry;
  prune(q, now, opts);
  return entry;
}

function prune(q, now, opts = LIMIT_DEFAULTS) {
  for (const [key, e] of Object.entries(q.entries)) {
    if (!e || typeof e !== 'object') delete q.entries[key];
    else if (e.status === 'resumed' && now - (e.resumedAt || e.at) > opts.keepResumedMs) delete q.entries[key];
    else if ((e.status === 'failed' || e.status === 'gone') && now - (e.failedAt || e.at) > opts.keepFailedMs) delete q.entries[key];
  }
  const keys = Object.keys(q.entries);
  for (const key of keys.slice(0, Math.max(0, keys.length - opts.maxEntries))) delete q.entries[key];
}

export const waitingEntries = (state) => Object.values(limitStore(state).entries).filter(e => e.status === 'waiting');
export const sortEntries = (list) => [...list].sort((a, b) => a.priority - b.priority || a.at - b.at);

// ---- the summary the owner sees --------------------------------------------------------------------------

export function limitSummary(state, now = Date.now()) {
  const q = limitStore(state);
  const waiting = waitingEntries(state);
  const all = Object.values(q.entries);
  const resumed = all.filter(e => e.status === 'resumed' && (e.resumedAt || 0) >= (q.episodeAt || 0)).length;
  const claude = waiting.find(e => e.agentId === 'claude');
  const untils = waiting.map(e => e.until).filter(u => typeof u === 'number' && Number.isFinite(u) && u > 0);
  return {
    waiting: waiting.length, resumed,
    until: untils.length ? Math.min(...untils) : null,
    kinds: [...new Set(waiting.map(e => e.limitKind))],
    nextWaveAt: q.nextWaveAt > now ? q.nextWaveAt : null,
    deferred: isCurrentUsage(q.deferred, now) ? q.deferred : null,
    usage: claude ? usageFor(state, claude.sub || null) : null,
  };
}

export const clockText = (ms, tz, now = Date.now()) => fmtClock(ms, tz, now);
const fmtClock = (ms, tz, now) => {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '';
  const zone = toIntlTimeZone(resolveOwnerTz(tz)) || 'UTC';
  const f = (opts) => new Intl.DateTimeFormat('en-GB', { timeZone: zone, hourCycle: 'h23', ...opts });
  const day = (x) => f({ year: 'numeric', month: '2-digit', day: '2-digit' }).format(x);
  const clock = f({ hour: '2-digit', minute: '2-digit' }).format(ms);
  return day(ms) === day(now) ? clock : `${f({ day: '2-digit', month: '2-digit' }).format(ms).replace('/', '.')} ${clock}`;
};
export function usageLine(usage, now = Date.now(), account = null) {
  const fmt = (w) => isCurrentUsage(w, now, w?.at ?? usage.at) ? `${Math.round(w.used * 100)}%`
    : w ? t('reading stale') : t('no reading');
  if (!usage) return '';
  const values = { five: fmt(usage.fiveHour), week: fmt(usage.week) };
  return account ? t('Claude usage, account {account} (percent used): 5 hours {five}, week {week}.', { account, ...values })
    : t('Claude usage (percent used): 5 hours {five}, week {week}.', values);
}

const AGENT_NAMES = { claude: 'Claude', codex: 'Codex', agy: 'Antigravity', vast: 'Vast' };
export const agentTitle = (id) => AGENT_NAMES[id] || (id ? String(id) : 'Claude');

export function summaryText(state, tz, now = Date.now()) {
  const s = limitSummary(state, now);
  const agent = [...new Set(waitingEntries(state).map(e => agentTitle(e.agentId)))].join('/') || 'Claude';
  const kind = { weekly: t('weekly'), opus: t('Opus'), five_hour: t('5-hour'), usage: '' };
  const label = s.kinds.length === 1 && kind[s.kinds[0]] ? ` (${kind[s.kinds[0]]})` : '';
  if (!s.waiting) {
    return s.resumed ? t('✅ The limit has reset: {n} paused tasks continued.', { n: s.resumed }) : t('The {agent} limit is not active.', { agent });
  }
  const reset = formatOwnerReset(s.until, tz);
  const lines = [reset
    ? t('⏸ {agent} limit{label} until {reset}: {n} tasks on pause. I will continue them myself after the reset, {size} at a time, with a pause between waves.', {
      agent, label, reset, n: s.waiting, size: LIMIT_DEFAULTS.waveSize })
    : t('⏸ {agent} limit{label} (reset time unknown): {n} tasks on pause. I will continue them myself after the reset, {size} at a time, with a pause between waves.', {
      agent, label, n: s.waiting, size: LIMIT_DEFAULTS.waveSize })];
  const kept = waitingEntries(state).filter(e => e.source === 'floor').length;
  if (kept) lines.push(t('{n} of them wait because the rest of the ordinary Claude account is kept for the orchestrator.', { n: kept }));
  if (s.resumed) lines.push(t('Already continued: {n}.', { n: s.resumed }));
  if (s.deferred) lines.push(t('Waiting: the {window} window is {used} full.', { window: s.deferred.window === 'week' ? t('weekly') : t('5-hour'), used: `${Math.round(s.deferred.used * 100)}%` }));
  else if (s.nextWaveAt) {
    const nextWave = formatOwnerReset(s.nextWaveAt, tz);
    if (nextWave) lines.push(t('Next wave at {time}.', { time: nextWave }));
  }
  const usage = usageLine(s.usage, now);
  if (usage) lines.push(usage);
  return lines.join('\n');
}

// ---- waves -----------------------------------------------------------------------------------------------

// deps: save(), probe(entry) -> { ok, until?, rateLimit? }, resume(entry) -> { ok?, rejected?, gone?, busy? },
//       probeOk?(entry) (e.g. clear the exhausted mark of the account), cfg? (overrides of LIMIT_DEFAULTS)
export async function runLimitTick(state, deps, now = Date.now()) {
  const opts = { ...LIMIT_DEFAULTS, ...(deps.cfg || {}) };
  const q = limitStore(state);
  const out = { probed: [], resumed: [], failed: [], deferred: null };
  prune(q, now, opts);
  if (now < q.nextWaveAt) return out;
  const ready = sortEntries(waitingEntries(state).filter(e => !keptEntry(e) && e.readyAt <= now));
  if (!ready.length) return out;
  const okKeys = new Set();
  let deferred = null;
  for (const key of new Set(ready.map(probeKey))) {
    const sample = ready.find(e => probeKey(e) === key);
    const hold = q.probes[key];
    if (hold && hold.nextAt > now && (hold.reason !== 'usage' || (sample.agentId === 'claude' && isCurrentUsage(hold, now)))) {
      if (hold.reason === 'usage') deferred = hold;
      continue;
    }
    let res;
    try { res = await deps.probe(sample); } catch (err) { res = { ok: false, error: String(err?.message || err).slice(0, 80) }; }
    out.probed.push({ key, ok: Boolean(res?.ok) });
    // Only the Claude probe supplies this schema. A Claude cache must not gate another provider or subscription.
    const sub = sample.sub || null;
    const usage = sample.agentId === 'claude' ? recordUsage(state, res?.rateLimit, now, sub) || usageFor(state, sub) : null;
    if (!res?.ok) {
      const tries = (hold?.tries || 0) + 1;
      q.probes[key] = { tries, nextAt: now + backoffMs(tries), reason: 'limit' };
      if (Number.isFinite(res?.until) && res.until > now) { // the limit is still on, with a new reset time
        for (const e of waitingEntries(state)) if (probeKey(e) === key) { e.until = res.until; e.readyAt = readyAtOf(res.until, opts); }
        q.probes[key].nextAt = Math.max(q.probes[key].nextAt, readyAtOf(res.until, opts));
      }
      continue;
    }
    const block = usageBlocks(usage, now, opts);
    if (block) { // do not open a wave on the last percents of the window
      q.probes[key] = { tries: 0, nextAt: now + opts.wavePauseMs, reason: 'usage', ...block };
      deferred = q.probes[key];
      continue;
    }
    delete q.probes[key];
    deps.probeOk?.(sample);
    okKeys.add(key);
  }
  q.deferred = deferred ? { window: deferred.window, used: deferred.used, resetsAt: deferred.resetsAt, at: deferred.at } : null;
  const batch = ready.filter(e => okKeys.has(probeKey(e))).slice(0, opts.waveSize);
  for (const e of batch) {
    let r;
    try { r = await deps.resume(e); } catch (err) { r = { rejected: true, error: String(err?.message || err).slice(0, 80) }; }
    if (r?.ok) { e.status = 'resumed'; e.resumedAt = now; out.resumed.push(e.id); }
    else if (r?.gone) { e.status = 'gone'; e.failedAt = now; }
    else if (r?.busy) e.readyAt = now + 2 * MIN; // no room on the server yet: not a failed try
    else if (r?.rejected && (e.tries = (e.tries || 0) + 1) < opts.maxTries) e.readyAt = now + 10 * MIN;
    else { e.status = 'failed'; e.failedAt = now; out.failed.push(e.id); }
  }
  if (batch.length) { q.nextWaveAt = now + opts.wavePauseMs; q.waves++; }
  deps.save?.();
  return out;
}

// "Continue now" from /limit: skip the clock, keep the probe (a task must not start into a live limit).
export function forceNow(state, now = Date.now()) {
  const q = limitStore(state);
  q.nextWaveAt = 0;
  q.probes = {};
  q.deferred = null;
  let n = 0;
  for (const e of waitingEntries(state)) { e.readyAt = now; n++; }
  return n;
}

export function dropWaiting(state) {
  const q = limitStore(state);
  const dropped = waitingEntries(state);
  for (const e of dropped) delete q.entries[e.id];
  q.probes = {};
  q.deferred = null;
  return dropped;
}
