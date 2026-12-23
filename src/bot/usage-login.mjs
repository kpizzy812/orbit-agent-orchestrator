// The subscription windows as Claude itself counts them: the endpoint behind /usage of Claude Code and the usage page.
//
// It answers only an interactive login (`claude /login`, scope user:profile), whose access token lies in
// <config dir>/.credentials.json. Long-lived tokens from `claude setup-token` are refused there: for such accounts the bot
// keeps the windows the CLI reports with every run (rate_limit_event), which are server figures as well.
//
// The token is read right before the request, goes only to api.anthropic.com, and is never stored, logged or refreshed
// (refreshing would rotate the login under the CLI; an expired token simply gives no reading until the CLI renews it).
import fs from 'node:fs';
import path from 'node:path';

export const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const MIN = 60_000, WEEK = 7 * 24 * 60 * MIN;
const EVERY_MS = 3 * MIN;            // not more often per login: the endpoint has a tight limit of its own
const FAIL_MS = 10 * MIN;
const MAX_BACKOFF_MS = 6 * 60 * MIN;
const SAME_RESET_MS = 5 * MIN;

// { five_hour: { utilization: 45, resets_at: ISO } } -> the rate_limit_event shape (0..1, epoch seconds), or null.
export function windowsFromUsage(body) {
  const unifiedWindows = {};
  for (const key of ['five_hour', 'seven_day']) {
    const w = body?.[key];
    if (!Number.isFinite(w?.utilization)) continue;
    const at = typeof w.resets_at === 'string' ? Date.parse(w.resets_at) : NaN;
    unifiedWindows[key] = { utilization: Math.min(1, Math.max(0, w.utilization / 100)), resetsAt: Number.isFinite(at) ? Math.round(at / 1000) : null };
  }
  return Object.keys(unifiedWindows).length ? { unifiedWindows } : null;
}

export function readLogin(dir, now = Date.now(), fsApi = fs) {
  try {
    const o = JSON.parse(fsApi.readFileSync(path.join(dir, '.credentials.json'), 'utf8')).claudeAiOauth;
    if (typeof o?.accessToken !== 'string' || !o.accessToken || !(o.expiresAt > now + 30_000)) return null;
    if (Array.isArray(o.scopes) && !o.scopes.includes('user:profile')) return null;
    return o.accessToken;
  } catch { return null; }
}

// Which account a reading belongs to. A login folder may hold another account than the token the runs use, so its reading
// is taken for a token account only when the weekly reset is the one that account's own runs reported.
export function ownerOf(rateLimit, { direct = null, candidates = [], weekReset }) {
  if (direct) return direct;
  const reset = rateLimit?.unifiedWindows?.seven_day?.resetsAt;
  if (!Number.isFinite(reset)) return null;
  const hits = candidates.filter((id) => {
    const known = weekReset(id);
    if (!Number.isFinite(known)) return false;
    const off = Math.abs(reset * 1000 - known) % WEEK; // the week may have rolled over since that run
    return Math.min(off, WEEK - off) <= SAME_RESET_MS;
  });
  return hits.length === 1 ? hits[0] : null;
}

// subs: the pool's accounts; ambientToken(): whether runs of the ambient account use something else than the ~/.claude login;
// weekReset(id): weekly reset (ms) last seen for an account; record(id, rateLimit, at): keep a reading.
export function createUsageLogins({ subs, homeDir, ambientToken = () => false, weekReset, record, fetchImpl = globalThis.fetch, now = Date.now, fsApi = fs, timeoutMs = 5000 }) {
  const nextAt = new Map(); // login folder -> no request before
  let running = null;

  const logins = () => {
    const out = new Map();
    for (const s of subs) {
      const dir = s.configDir || (homeDir ? path.join(homeDir, '.claude') : null);
      if (!dir) continue;
      const own = !s.token && (Boolean(s.configDir) || !ambientToken());
      if (!out.has(dir) || own) out.set(dir, own ? s.id : null);
    }
    return out;
  };

  async function one(dir, direct) {
    const at = now();
    if ((nextAt.get(dir) || 0) > at) return;
    const token = readLogin(dir, at, fsApi);
    if (!token) return;
    nextAt.set(dir, at + EVERY_MS);
    try {
      const res = await fetchImpl(USAGE_URL, {
        headers: { Authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20', Accept: 'application/json' },
        redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        const wait = Number(res.headers?.get?.('retry-after')) * 1000;
        nextAt.set(dir, at + Math.min(MAX_BACKOFF_MS, Math.max(FAIL_MS, wait || 0)));
        return;
      }
      const rateLimit = windowsFromUsage(await res.json());
      const candidates = subs.filter(s => s.token || !s.configDir).map(s => s.id);
      const id = rateLimit && ownerOf(rateLimit, { direct, candidates, weekReset });
      if (id) record(id, rateLimit, now());
    } catch { nextAt.set(dir, at + FAIL_MS); } // no network, timeout, not JSON: the last CLI reading stays
  }

  return {
    // Never throws; calls during a running refresh share it.
    refresh() {
      running ||= Promise.resolve().then(() => Promise.all([...logins()].map(([dir, direct]) => one(dir, direct)))).catch(() => {}).then(() => { running = null; });
      return running;
    },
  };
}
