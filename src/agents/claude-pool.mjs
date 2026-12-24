// A pool of Claude Code subscriptions: new sessions go to the least-loaded account (or to the first available one of
// the priority list), a session stays on the account it started on, and an account that hit its usage limit is
// skipped until its reset time.
//
// Configuration (.env, literal KEY=value):
//   CLAUDE_SUBSCRIPTIONS=work,personal        ids, comma-separated ([a-z0-9_-], up to 24 characters)
//   CLAUDE_SUB_<ID>_CONFIG_DIR=/abs/path      separate CLAUDE_CONFIG_DIR (log in once with: CLAUDE_CONFIG_DIR=<dir> claude /login)
//   CLAUDE_SUB_<ID>_OAUTH_TOKEN=...           or a long-lived token from `claude setup-token`
//   CLAUDE_SUB_PRIORITY=personal,work         optional: spend the accounts in this order, the next one only while the
//                                             previous ones are exhausted; accounts not listed come last
//   CLAUDE_SUB_DISABLED=work                  optional: never give these accounts to a new session, also when all the
//                                             others are exhausted; the bot runs nothing on them: an old session continues
//                                             as a new one elsewhere, work that waited for their reset is dropped
//   CLAUDE_SUB_RESERVE=personal               optional: one manual-only account. The bot never picks it by itself; the owner
//                                             sends one waiting task there, switches the orchestrator / new tasks to it, or
//                                             lets the night shift use it until a given time
// <ID> is the id in upper case with "-" replaced by "_". An id with neither variable is the ambient login of the
// service user (~/.claude and CLAUDE_CODE_OAUTH_TOKEN). Without CLAUDE_SUBSCRIPTIONS there is one such account.
import fs from 'node:fs';
import path from 'node:path';

const ID = /^[a-z0-9][a-z0-9_-]{0,23}$/;
const DEFAULT_ID = 'default';
const HOLD_MAX_MS = 7 * 24 * 3600 * 1000;
const MAX_PINS = 2000;
export const GRANT_MAX_MS = 24 * 3600 * 1000;
const CLOCK_SLACK_MS = 60_000; // an ordinary correction of the server clock
const SEEN_EVERY_MS = 5 * 60_000;
const envKey = (id, suffix) => `CLAUDE_SUB_${id.toUpperCase().replace(/-/g, '_')}_${suffix}`;

// Returns { subs, errors }. Messages carry variable names only, never values.
export function parseSubscriptions(env = {}) {
  const raw = String(env.CLAUDE_SUBSCRIPTIONS || '').split(',').map(s => s.trim()).filter(Boolean);
  if (!raw.length) return { subs: [{ id: DEFAULT_ID, configDir: null, token: null }], errors: [] };
  const subs = [], errors = [], seen = new Set();
  for (const id of raw) {
    if (!ID.test(id)) { errors.push('CLAUDE_SUBSCRIPTIONS: invalid id'); continue; }
    if (seen.has(id)) { errors.push(`CLAUDE_SUBSCRIPTIONS: duplicate id ${id}`); continue; }
    seen.add(id);
    const configDir = (env[envKey(id, 'CONFIG_DIR')] || '').trim() || null;
    const token = (env[envKey(id, 'OAUTH_TOKEN')] || '').trim() || null;
    if (configDir && (!path.isAbsolute(configDir) || /[\x00-\x1f]/.test(configDir))) {
      errors.push(`${envKey(id, 'CONFIG_DIR')}: an absolute path is required`);
      continue;
    }
    subs.push({ id, configDir: configDir && path.resolve(configDir), token });
  }
  if (!subs.length) subs.push({ id: DEFAULT_ID, configDir: null, token: null });
  return { subs, errors };
}

// CLAUDE_SUB_PRIORITY -> { priority, errors }; unknown and repeated ids are reported and ignored.
export function parsePriority(env = {}, subs = parseSubscriptions(env).subs) {
  const priority = [], errors = [];
  for (const id of String(env.CLAUDE_SUB_PRIORITY || '').split(',').map(s => s.trim()).filter(Boolean)) {
    if (!subs.some(s => s.id === id)) errors.push(`CLAUDE_SUB_PRIORITY: ${ID.test(id) ? `unknown id ${id}` : 'invalid id'}`);
    else if (priority.includes(id)) errors.push(`CLAUDE_SUB_PRIORITY: duplicate id ${id}`);
    else priority.push(id);
  }
  return { priority, errors };
}

// CLAUDE_SUB_DISABLED -> { disabled, errors }. Ids are matched case-insensitively: a slip here would spend an
// account that must not be used. Disabling every account is refused.
export function parseDisabled(env = {}, subs = parseSubscriptions(env).subs) {
  const disabled = [], errors = [];
  for (const id of String(env.CLAUDE_SUB_DISABLED || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean)) {
    if (!subs.some(s => s.id === id)) errors.push(`CLAUDE_SUB_DISABLED: ${ID.test(id) ? `unknown id ${id}` : 'invalid id'}`);
    else if (!disabled.includes(id)) disabled.push(id);
  }
  if (disabled.length === subs.length) return { disabled: [], errors: [...errors, 'CLAUDE_SUB_DISABLED: at least one account must stay enabled'] };
  return { disabled, errors };
}

// CLAUDE_SUB_RESERVE -> { reserve, errors }: one id (case-insensitive), never the only account left for the bot.
export function parseReserve(env = {}, subs = parseSubscriptions(env).subs, disabled = parseDisabled(env, subs).disabled) {
  const id = String(env.CLAUDE_SUB_RESERVE || '').trim().toLowerCase();
  if (!id) return { reserve: null, errors: [] };
  if (!subs.some(s => s.id === id)) return { reserve: null, errors: [`CLAUDE_SUB_RESERVE: ${ID.test(id) ? `unknown id ${id}` : 'one account id is required'}`] };
  if (disabled.includes(id)) return { reserve: null, errors: [`CLAUDE_SUB_RESERVE: ${id} is disabled`] };
  if (!subs.some(s => s.id !== id && !disabled.includes(s.id))) return { reserve: null, errors: ['CLAUDE_SUB_RESERVE: another account must stay for ordinary work'] };
  return { reserve: id, errors: [] };
}

// Environment for one CLI process on the given subscription. `base` already holds the ambient credentials.
export function applySubscription(base, sub) {
  const e = { ...base };
  if (!sub || (!sub.configDir && !sub.token)) return e;
  // Another account must never inherit the ambient credentials: they would override the account's own login.
  delete e.CLAUDE_CODE_OAUTH_TOKEN;
  delete e.ANTHROPIC_API_KEY;
  delete e.ANTHROPIC_AUTH_TOKEN;
  if (sub.configDir) e.CLAUDE_CONFIG_DIR = sub.configDir; else delete e.CLAUDE_CONFIG_DIR;
  if (sub.token) e.CLAUDE_CODE_OAUTH_TOKEN = sub.token;
  return e;
}

export function sessionFileExists(configDir, convId, fsApi = fs) {
  if (!configDir || !convId || /[\\/]|\.\./.test(convId)) return false;
  const base = path.join(configDir, 'projects');
  try {
    return fsApi.readdirSync(base).some(entry => fsApi.existsSync(path.join(base, entry, `${convId}.jsonl`)));
  } catch { return false; }
}

// state.claudePool = { pins: { convId: subId }, exhausted: { subId: { until, at } }, cursor: n, priority?: [subId] } lives in the bot
// state. A stored priority (set with the /usage buttons) overrides the configured one; [] means balance by load.
export function createClaudePool({ subs, priority = [], disabled = [], reserve = null, getState, save = () => {}, now = Date.now, homeDir = '', cooldownMs = 30 * 60 * 1000, fsApi = fs }) {
  const list = subs.length ? subs : [{ id: DEFAULT_ID, configDir: null, token: null }];
  const byId = new Map(list.map(s => [s.id, s]));
  const held = byId.has(reserve) && !disabled.includes(reserve) ? reserve : null; // only on the owner's button
  const gone = new Set(disabled);
  const off = new Set(held ? [...disabled, held] : disabled); // what the bot never picks by itself
  const enabled = list.filter(s => !off.has(s.id)); // the only accounts a new session may get
  let clockSeen = 0; // the latest time seen while a permission was looked at
  const leases = new Map(); // lease -> sub id; in-flight processes (in memory only, they die with the bot)
  const store = () => {
    const state = getState();
    const p = state.claudePool;
    if (!p || typeof p !== 'object' || Array.isArray(p)) state.claudePool = { pins: {}, exhausted: {}, cursor: 0 };
    const q = state.claudePool;
    for (const key of ['pins', 'exhausted']) if (!q[key] || typeof q[key] !== 'object' || Array.isArray(q[key])) q[key] = {};
    if (!Number.isSafeInteger(q.cursor) || q.cursor < 0) q.cursor = 0;
    return q;
  };
  const loadOf = id => { let n = 0; for (const v of leases.values()) if (v === id) n++; return n; };
  const exhaustedUntil = id => {
    const s = store();
    const hold = s.exhausted[id];
    if (!hold) return 0;
    if (!(hold.until > now()) || hold.until - now() > HOLD_MAX_MS) { delete s.exhausted[id]; save(); return 0; }
    return hold.until;
  };
  const dirOf = sub => sub.configDir || (homeDir ? path.join(homeDir, '.claude') : null);

  // Legacy sessions (started before the pool) have no pin: find the account whose folder holds the session file.
  function locate(convId) {
    const hits = list.filter(s => sessionFileExists(dirOf(s), convId, fsApi));
    // Accounts may share a folder: the reserve is assumed only when no other account has the file.
    return (hits.find(s => s.id === DEFAULT_ID) || hits.find(s => s.id !== held) || hits[0] || null)?.id || null;
  }
  // The account a session may be resumed on without the owner asking: never the reserve.
  const ownerOf = convId => {
    const id = convId ? store().pins[convId] || locate(convId) : null;
    return id && id !== held && byId.has(id) ? id : null;
  };

  const priorityOrder = () => {
    const saved = store().priority;
    return [...new Set(Array.isArray(saved) ? saved : priority)].filter(id => byId.has(id) && !off.has(id));
  };

  function pickNew(only = null) {
    const s = store();
    // A run on another host may use only some accounts; a disabled one is never among them.
    const hosted = only ? enabled.filter(x => only.includes(x.id)) : enabled;
    const allowed = hosted.length ? hosted : enabled;
    const open = allowed.filter(x => !exhaustedUntil(x.id));
    const preferred = priorityOrder().find(id => open.some(x => x.id === id));
    if (preferred) return { sub: byId.get(preferred), allExhausted: false };
    const pool = open.length ? open : [...allowed].sort((a, b) => exhaustedUntil(a.id) - exhaustedUntil(b.id)).slice(0, 1);
    const min = Math.min(...pool.map(x => loadOf(x.id)));
    const tied = pool.filter(x => loadOf(x.id) === min);
    // Round-robin among equals: the first tied account at or after the cursor.
    let chosen = tied[0];
    for (let i = 0; i < list.length; i++) {
      const cand = list[(s.cursor + i) % list.length];
      if (tied.includes(cand)) { chosen = cand; break; }
    }
    s.cursor = (list.indexOf(chosen) + 1) % list.length;
    return { sub: chosen, allExhausted: !open.length };
  }

  function pin(convId, id) {
    if (!convId || !byId.has(id)) return;
    const s = store();
    if (s.pins[convId] === id) return;
    delete s.pins[convId];
    s.pins[convId] = id;
    const keys = Object.keys(s.pins);
    for (const old of keys.slice(0, Math.max(0, keys.length - MAX_PINS))) delete s.pins[old];
    save();
  }

  // The sessions the owner sent to the reserve under the switch of new tasks: they stay there while it is on.
  const heldSessions = () => {
    const m = held && store().manual;
    if (!m?.tasks) return null;
    // A switch made before this was recorded: what sits on the reserve now is what it sent there.
    return m.sent ||= Object.fromEntries(Object.entries(store().pins).filter(([, id]) => id === held).map(([convId]) => [convId, 1]));
  };

  return {
    subs: list,
    multi: list.length > 1,
    enabled,
    reserveId: () => held,
    // The owner's own switch to the reserve: { leader, tasks, sawBusy, reminded }. Stays until he switches back.
    manual: () => (held && store().manual) || {},
    setManual(patch) {
      if (!held) return false;
      const m = { ...store().manual, ...patch };
      // A new switch starts with no sessions; switching back releases all of them.
      if (!m.tasks) delete m.sent; else if (!store().manual?.tasks) m.sent = {};
      if (m.leader || m.tasks) store().manual = m; else delete store().manual;
      save();
      return true;
    },
    // The owner's permission for night-shift tasks to use the reserve as well, until a moment (0: none). It names the
    // account it was given for, is asked for at every start and ends by itself; the pool never extends or renews it.
    grantUntil() {
      const g = store().grant;
      if (!g) return 0;
      // The clock went back: how much of the time was used is unknown, so the permission is over for good.
      const at = now();
      if (at < Math.max(clockSeen, Number(g.at) || 0, Number(g.seen) || 0) - CLOCK_SLACK_MS) {
        clockSeen = at;
        delete store().grant;
        save();
        return 0;
      }
      clockSeen = Math.max(clockSeen, at);
      if (at - Math.max(Number(g.seen) || 0, Number(g.at) || 0) >= SEEN_EVERY_MS) { g.seen = at; save(); } // also for the time after a crash
      return held && g.account === held && Number.isSafeInteger(g.until) && g.until > now() && g.until - now() <= GRANT_MAX_MS ? g.until : 0;
    },
    setGrant(until) {
      if (!held) return false;
      if (until !== null && !(Number.isSafeInteger(until) && until > now() && until - now() <= GRANT_MAX_MS)) return false;
      clockSeen = now();
      if (until === null) delete store().grant; else store().grant = { account: held, until, at: now() };
      save();
      return true;
    },
    holdOnReserve(convId) {
      const sent = convId && heldSessions();
      if (!sent || sent[convId]) return;
      sent[convId] = 1;
      const keys = Object.keys(sent);
      for (const old of keys.slice(0, Math.max(0, keys.length - MAX_PINS))) delete sent[old];
      save();
    },
    heldByOwner: convId => Boolean(convId && heldSessions()?.[convId] && (store().pins[convId] || locate(convId)) === held),
    reservedFor: convId => Boolean(held && convId && (store().pins[convId] || locate(convId)) === held),
    // A session continued elsewhere: the old id leads to the newest one the bot may resume, or null.
    recordMove(from, to) {
      if (!from || !to || from === to) return;
      const moved = store().moved ||= {};
      delete moved[from];
      moved[from] = to;
      const keys = Object.keys(moved);
      for (const old of keys.slice(0, Math.max(0, keys.length - MAX_PINS))) delete moved[old];
      save();
    },
    movedTo(convId) {
      const s = store();
      const closed = id => off.has(s.pins[id] || locate(id)); // disabled or the reserve
      if (!off.size || !s.moved?.[convId] || !closed(convId)) return null;
      let id = convId;
      for (let hop = 0; hop < 10 && s.moved[id] && closed(id); hop++) id = s.moved[id];
      return closed(id) ? null : id;
    },
    get: id => byId.get(id) || null,
    usable: id => byId.has(id) && !off.has(id), // may get new sessions
    disabled: id => gone.has(id),
    // The session sits on a disabled account: it must not be resumed.
    disabledFor: convId => gone.size > 0 && gone.has(store().pins[convId] || locate(convId)),

    // Choose the account for a CLI process. convId is the session being resumed (null for a new one).
    // `only`: ids this run may use (a run on another host). A session pinned elsewhere is the caller's check, see accountFor().
    // `use`: the owner sent this one run to the reserve account. Nothing else ever gets it.
    acquire({ convId = null, only = null, use = null } = {}) {
      let sub = null, how = 'new', allExhausted = false;
      if (use && use === held) { sub = byId.get(held); how = 'reserve'; }
      else if (convId) {
        const pinned = store().pins[convId];
        if (pinned && pinned !== held && byId.has(pinned)) { sub = byId.get(pinned); how = 'pinned'; }
        else {
          const found = locate(convId);
          if (found && found !== held) { sub = byId.get(found); how = 'located'; }
        }
      }
      if (!sub) ({ sub, allExhausted } = pickNew(only));
      if (convId) pin(convId, sub.id);
      const lease = { id: sub.id, convId, released: false };
      leases.set(lease, sub.id);
      return {
        sub, how, allExhausted: how === 'new' ? allExhausted : Boolean(exhaustedUntil(sub.id)),
        // A new session learns its id from the CLI: bind it as soon as it is known.
        bind(id) { lease.convId = id; pin(id, sub.id); },
        release() { leases.delete(lease); lease.released = true; },
      };
    },

    // Read-only twin of acquire(): which account a process for this session would use and until when it is limited
    // (until is 0 when it is free). For a new session: all accounts limited -> the one that frees up first.
    // The account acquire() would give a run restricted to `only`: null when it is pinned outside or all are limited.
    accountFor({ convId = null, only }) {
      const pinned = ownerOf(convId);
      const open = id => only.includes(id) && byId.has(id) && !exhaustedUntil(id);
      return pinned ? (open(pinned) ? pinned : null) : enabled.map(x => x.id).find(open) || null;
    },

    limitFor({ convId = null } = {}) {
      let sub = byId.get(ownerOf(convId)) || null;
      if (!sub) {
        if (enabled.some(x => !exhaustedUntil(x.id))) return { subId: null, until: 0 };
        sub = [...enabled].sort((a, b) => exhaustedUntil(a.id) - exhaustedUntil(b.id))[0];
      }
      return { subId: sub.id, until: exhaustedUntil(sub.id) };
    },

    markExhausted(id, until = null) {
      if (!byId.has(id)) return null;
      const t0 = now();
      const at = Number.isSafeInteger(until) && until > t0 && until - t0 <= HOLD_MAX_MS ? until : t0 + cooldownMs;
      store().exhausted[id] = { until: at, at: t0 };
      save();
      return at;
    },
    clearExhausted(id) {
      const s = store();
      if (!s.exhausted[id]) return false;
      delete s.exhausted[id];
      save();
      return true;
    },
    exhaustedUntil,
    // A free account in priority order (accounts outside the list come last), or null; never a disabled one. Takes no lease.
    freeSub: (except = null) => [...priorityOrder(), ...enabled.map(x => x.id)].find(id => id !== except && !exhaustedUntil(id)) || null,

    // Order in which new sessions spend the accounts; [] = balance by load. Existing sessions keep their account.
    priority: priorityOrder,
    // Put one account first (the others keep their order behind it); null = balance by load. Saved in the state.
    prefer(id) {
      if (id !== null && (!byId.has(id) || off.has(id))) return false;
      store().priority = id === null ? [] : [...new Set([id, ...priorityOrder(), ...enabled.map(x => x.id)])];
      save();
      return true;
    },

    // Status view. Never includes tokens or folders.
    snapshot() {
      const s = store();
      const sessions = new Map(list.map(x => [x.id, 0]));
      for (const id of Object.values(s.pins)) if (sessions.has(id)) sessions.set(id, sessions.get(id) + 1);
      return list.map(x => ({ id: x.id, active: loadOf(x.id), sessions: sessions.get(x.id), exhaustedUntil: exhaustedUntil(x.id) || null, disabled: gone.has(x.id), reserve: x.id === held }));
    },
    pinnedTo: convId => store().pins[convId] || null,
  };
}
