// Outgoing Telegram call scheduler. All ORBIT topics live in one supergroup, and Telegram limits a group to ~20 messages
// a minute (~1/s per chat, ~30/s overall). Every running session wants typing and status edits, so low-value calls
// are budgeted: owner-facing messages (high) always get through, status edits are coalesced to their latest version,
// typing is dropped when the chat has no spare budget.
// reserve: group slots per minute that background calls (normal/status/typing) leave free for 'high' ones, i.e. for the
// owner's own taps and messages (bot.mjs marks calls made while handling an owner update as high).
export const LIMITS = { groupPerMin: 18, chatGapMs: 1100, globalPerSec: 25, lowShare: 0.6, typingGapMs: 4500, reserve: 6 };
const HIGH = 0, NORMAL = 1, STATUS = 2, TYPING = 3;
const rank = { high: HIGH, normal: NORMAL, status: STATUS, typing: TYPING };

export function createScheduler({ now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, log = () => {}, limits = {}, logEveryMs = 60_000 } = {}) {
  const L = { ...LIMITS, ...limits };
  const chats = new Map();       // chat -> { times: [], last: 0, blockedUntil: 0, typingAt: 0, pending: Map(key -> job), stats, active: Map(key -> ts) }
  let globalTimes = [];
  let flushTimer = null;
  let logTimer = null;
  const chatOf = (id) => {
    const k = String(id);
    if (!chats.has(k)) chats.set(k, { id: k, group: String(id).startsWith('-'), times: [], last: 0, blockedUntil: 0, typingAt: 0, pending: new Map(), active: new Map(), stats: { calls: 0, limited: 0, delayed: 0, coalesced: 0, dropped: 0 } });
    return chats.get(k);
  };
  const prune = (c, t) => { c.times = c.times.filter((x) => t - x < 60_000); globalTimes = globalTimes.filter((x) => t - x < 1000); };

  // Milliseconds to wait before a call of this class may go out (0 = now), given what already left.
  function waitFor(c, prio, t) {
    prune(c, t);
    let wait = Math.max(0, c.blockedUntil - t, prio >= STATUS ? c.last + L.chatGapMs - t : 0); // the 1/s spacing only throttles low-value calls
    if (globalTimes.length >= L.globalPerSec) wait = Math.max(wait, 1000 - (t - globalTimes[0]));
    if (c.group) {
      const background = L.groupPerMin - L.reserve;
      const cap = prio === HIGH ? L.groupPerMin : prio >= STATUS ? Math.min(background, Math.floor(L.groupPerMin * L.lowShare)) : background;
      if (c.times.length >= cap) wait = Math.max(wait, 60_000 - (t - c.times[c.times.length - cap]) + 1);
    }
    return wait;
  }
  function take(c, t) { c.times.push(t); c.last = t; globalTimes.push(t); c.stats.calls++; }
  const armLog = () => {
    if (logTimer) return;
    logTimer = setTimer(() => {
      logTimer = null;
      for (const c of chats.values()) {
        const s = c.stats;
        if (s.limited || s.delayed || s.coalesced || s.dropped) log({ event: 'tg.rate', chat: c.id, per_min: c.times.length, ...s, pending: c.pending.size });
        c.stats = { calls: 0, limited: 0, delayed: 0, coalesced: 0, dropped: 0 };
      }
    }, logEveryMs);
    logTimer.unref?.();
  };
  function flush() {
    flushTimer = null;
    const t = now();
    let next = Infinity;
    for (const c of chats.values()) {
      for (const [key, job] of [...c.pending]) {
        const w = waitFor(c, STATUS, t);
        if (w > 0) { next = Math.min(next, w); continue; }
        c.pending.delete(key); take(c, t);
        job.run().then(job.resolve, job.reject);
      }
    }
    if (next < Infinity) { flushTimer = setTimer(flush, next + 5); flushTimer.unref?.(); }
  }
  const armFlush = (ms) => { if (!flushTimer) { flushTimer = setTimer(flush, ms + 5); flushTimer.unref?.(); } };

  // run(): `exec` performs the real call. opts: { priority, key } (key identifies a status message to coalesce).
  async function run(method, body, opts, exec) {
    const chatId = body?.chat_id;
    if (chatId == null || method === 'answerCallbackQuery') return exec();
    const c = chatOf(chatId);
    const prio = rank[opts?.priority] ?? NORMAL;
    armLog();
    const t = now();
    if (prio === TYPING) {
      if (t - c.typingAt < L.typingGapMs || waitFor(c, prio, t) > 0) { c.stats.dropped++; return { ok: true, result: true }; }
      c.typingAt = t; take(c, t); return exec();
    }
    // The owner's own fresh request: "typing" is the instant visible answer. A chat action is not a message, so it does
    // not spend the group's message budget; it only respects a 429 block for the chat.
    if (method === 'sendChatAction' && prio === HIGH) {
      if (c.blockedUntil > t) { c.stats.dropped++; return { ok: true, result: true }; }
      c.typingAt = t; return exec();
    }
    if (prio === STATUS) {
      const key = opts.key || `${method}:${body.message_id}`;
      c.active.set(key, t);
      const w = waitFor(c, prio, t);
      if (w > 0 || c.pending.size) {
        if (c.pending.has(key)) { c.stats.coalesced++; c.pending.get(key).run = () => exec(); return c.pending.get(key).promise; }
        c.stats.delayed++;
        let resolve, reject;
        const promise = new Promise((a, b) => { resolve = a; reject = b; });
        c.pending.set(key, { run: () => exec(), resolve, reject, promise });
        armFlush(w || 50);
        return promise;
      }
      take(c, t); return exec();
    }
    // Re-check after every wait: other calls may have taken the slot meanwhile (sending anyway is what earns a 429).
    let w = waitFor(c, prio, t);
    if (w > 0) c.stats.delayed++;
    while (w > 0) {
      await new Promise((r) => setTimer(r, w + 5));
      w = waitFor(c, prio, now());
    }
    take(c, now());
    return exec();
  }
  // Telegram said 429 for this chat: everything for it waits.
  function limited(chatId, seconds) {
    const c = chatOf(chatId);
    c.stats.limited++;
    c.blockedUntil = Math.max(c.blockedUntil, now() + seconds * 1000 + 300);
  }
  // How often one session may edit its status in this chat: grows with the number of live sessions.
  function statusIntervalMs(chatId) {
    const c = chatOf(chatId), t = now();
    for (const [k, ts] of c.active) if (t - ts > 90_000) c.active.delete(k);
    const n = Math.max(1, c.active.size);
    return Math.min(60_000, 12_000 + 4_000 * (n - 1));
  }
  return { run, limited, statusIntervalMs, stats: () => Object.fromEntries([...chats].map(([k, c]) => [k, { ...c.stats, pending: c.pending.size }])) };
}
