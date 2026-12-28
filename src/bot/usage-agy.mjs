// The quota of Antigravity, asked from its CLI (`agy usage --json`, no model is run). The CLI reports what is LEFT of each
// window; everything here keeps what is SPENT, like the other accounts. A window without a reset time stays without one.
// The CLI missing, signed out, silent or speaking another format all mean the same: no data.
import { spawn as nodeSpawn } from 'node:child_process';
import { t } from '../i18n.mjs';
import { formatOwnerReset } from '../quota-owner-time.mjs';
import { LEDGER_VERSION } from './usage-ledger.mjs';

const MIN = 60_000;
const FRESH_MS = 20_000;        // runs that end together share one reading
const STALE_MS = 5 * MIN;       // a shown reading older than this is asked again, in the background
const SHOW_MS = 120 * MIN;      // older than this it is not shown at all
const NEAR_MS = 5 * MIN;        // a reading further from the start or the end of a run says nothing about the run
const WINDOW = { weekly: 'week', '5h': 'fiveHour' };

export function parseAgyUsage(text, at = Date.now()) {
  let body;
  try { body = JSON.parse(String(text).trim().split('\n').findLast((line) => line.startsWith('{'))); } catch { return null; }
  if (body?.status !== 'SUCCESS' || !Array.isArray(body.command?.data?.groups)) return null;
  const groups = [];
  for (const group of body.command.data.groups.slice(0, 6)) {
    const name = String(group?.name || '').replace(/\s+models$/i, '').replace(/[^\w .()-]+/g, '').slice(0, 40);
    const out = { key: null, name };
    for (const b of Array.isArray(group?.buckets) ? group.buckets : []) {
      const window = WINDOW[b?.window], left = b?.remaining_fraction;
      if (!window || out[window] || !Number.isFinite(left) || left < 0 || left > 1) continue;
      const reset = typeof b.reset_time === 'string' ? Date.parse(b.reset_time) : NaN;
      out[window] = { used: Math.round((1 - left) * 1e4) / 1e4, resetsAt: Number.isFinite(reset) ? reset : null };
      out.key ||= String(b.id || '').replace(/-(?:weekly|5h)$/, '').toLowerCase().replace(/[^a-z0-9_-]+/g, '').slice(0, 24) || null;
    }
    if (name && out.key) groups.push(out);
  }
  return groups.length ? { at, groups } : null;
}

// One question to the CLI, never throws. The whole process group goes on a timeout: a signed-out CLI may wait for a login.
export function askAgyUsage({ bin, env = process.env, cwd = '/', timeoutMs = 8_000, spawn = nodeSpawn, now = Date.now } = {}) {
  if (!bin) return Promise.resolve(null);
  return new Promise((resolve) => {
    let child, out = '', done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child?.kill('SIGKILL'); } catch {} }
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    try { child = spawn(bin, ['usage', '--json'], { env, cwd, stdio: ['ignore', 'pipe', 'ignore'], detached: true }); } catch { return finish(null); }
    child.on('error', () => finish(null));
    child.stdout.on('data', (chunk) => { if (out.length < 100_000) out += chunk; });
    child.on('close', (code) => finish(code === 0 ? parseAgyUsage(out, now()) : null));
  });
}

// The windows as the journal keeps them: { gemini: { week: { u, r }, five_hour: { u, r } } }, r in seconds or null.
export function agyWindows(reading) {
  if (!reading) return null;
  const mark = (w) => ({ u: w.used, r: w.resetsAt ? Math.round(w.resetsAt / 1000) : null });
  return Object.fromEntries(reading.groups.map((g) => [g.key, { ...(g.week ? { week: mark(g.week) } : {}), ...(g.fiveHour ? { five_hour: mark(g.fiveHour) } : {}) }]));
}

export const agyLimitsLine = (reading) => (reading ? { v: LEDGER_VERSION, kind: 'limits', agent: 'agy', at: reading.at, windows: agyWindows(reading) } : null);

export function createAgyMeter({ ask, now = Date.now }) {
  let last = null, tried = 0, pending = null;
  const live = new Map(); // run id -> { start, shared, before }
  // A reading taken at `since` or later. null when the CLI gives none now.
  async function read(since = now() - FRESH_MS) {
    if (last && last.at >= since) return last;
    if (pending) { await pending; return read(since); }
    if (!last && tried && now() - tried < FRESH_MS) return null;
    tried = now();
    pending = Promise.resolve().then(ask).catch(() => null).then((r) => { last = r; }).finally(() => { pending = null; });
    await pending;
    return last;
  }
  // What is known right now, without waiting: an answer of the bot is never held for the CLI.
  function peek() {
    const age = last ? now() - last.at : Infinity;
    if (age > STALE_MS && now() - tried > STALE_MS) void read(now());
    return age <= SHOW_MS ? last : null;
  }
  return {
    read, peek,
    begin(id) {
      const run = { start: now(), shared: live.size > 0, before: read() };
      for (const other of live.values()) other.shared = true;
      live.set(id, run);
    },
    async end(id) {
      const run = live.get(id);
      if (!run) return null;
      live.delete(id);
      const end = now();
      const [before, after] = await Promise.all([run.before, read(end)]);
      const near = (r, t0) => (r && Math.abs(r.at - t0) <= NEAR_MS ? { at: r.at, windows: agyWindows(r) } : null);
      const b = near(before, run.start), a = near(after, end);
      return { ...(b ? { before: b } : {}), ...(a ? { after: a } : {}), ...(run.shared ? { shared: true } : {}) };
    },
    drop: (id) => live.delete(id),
  };
}

export const agyGroupName = (name) => (name === 'Claude and GPT' ? t('Claude and GPT') : name);

// One line for the orchestrator: what is spent and left outside Claude. codex, agy: readings or null; `shown` says which of
// the two are installed at all.
export function otherLimitsLine({ codex, agy, shown = {}, tz, now = Date.now() }) {
  const window = (w, label) => {
    if (!w || (w.resetsAt && w.resetsAt <= now)) return null;
    const reset = formatOwnerReset(w.resetsAt, tz), spent = Number((w.used * 100).toFixed(1)), left = Number((100 - w.used * 100).toFixed(1));
    return t('{label}: {used} used, {remaining} remaining{reset}', { label, used: `${spent}%`, remaining: `${left}%`, reset: reset ? ` (${t('resets')} ${reset})` : '' });
  };
  const account = (name, r) => `${name}: ${[window(r?.fiveHour, t('5 hours')), window(r?.week, t('week'))].filter(Boolean).join(', ') || t('no data')}`;
  const parts = [];
  if (shown.codex) parts.push(account('Codex', codex && now - codex.at < 60 * MIN ? codex : null));
  if (shown.agy) parts.push(...(agy ? agy.groups.map((g) => account(`Antigravity ${agyGroupName(g.name)}`, g)) : [account('Antigravity', null)]));
  return parts.length ? t('Other subscriptions (data): {parts}.', { parts: parts.join('; ') }) : '';
}
