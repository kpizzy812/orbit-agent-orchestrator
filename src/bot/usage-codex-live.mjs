// The weekly window of the Codex subscription, asked from the Codex CLI itself (`codex app-server`, account/rateLimits/read).
// It answers in about a second and spends no tokens. Sessions the bot starts through the Claude Code proxy leave nothing in
// ~/.codex/sessions, so the local files (usage-codex.mjs) are only the fallback for installs where the CLI cannot answer.
import { spawn as nodeSpawn } from 'node:child_process';

const MIN = 60_000;
const FRESH_MS = 20_000;       // runs that end together share one reading
const RETRY_MS = 5 * MIN;      // after a failure the CLI is not asked again at once
const NEAR_MS = 5 * MIN;       // a reading further from the start or the end of a run says nothing about the run

export function windowsFromCodex(snapshot, at) {
  const out = { at };
  for (const w of [snapshot?.primary, snapshot?.secondary]) {
    const key = w?.windowDurationMins === 300 ? 'fiveHour' : w?.windowDurationMins === 10080 ? 'week' : null;
    if (!key || out[key] || !Number.isFinite(w.usedPercent) || w.usedPercent < 0) continue;
    out[key] = { used: Math.min(1, w.usedPercent / 100), resetsAt: w.resetsAt > 0 ? w.resetsAt * 1000 : null };
  }
  return out.fiveHour || out.week ? out : null;
}

// One question to the CLI. Never throws: null when it is missing, not signed in, or silent. Nothing it prints is kept.
export function askCodexLimits({ bin, env = process.env, cwd = '/', timeoutMs = 10_000, spawn = nodeSpawn, now = Date.now } = {}) {
  if (!bin) return Promise.resolve(null);
  return new Promise((resolve) => {
    let child, buf = '', done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { child?.kill('SIGKILL'); } catch {}
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    try { child = spawn(bin, ['app-server'], { env, cwd, stdio: ['pipe', 'pipe', 'ignore'] }); } catch { return finish(null); }
    const send = (message) => { try { child.stdin.write(`${JSON.stringify(message)}\n`); } catch { finish(null); } };
    child.on('error', () => finish(null));
    child.on('close', () => finish(null));
    child.stdin.on('error', () => finish(null));
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      let nl;
      while (!done && (nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id === 1) { send({ method: 'initialized' }); send({ id: 2, method: 'account/rateLimits/read' }); }
        if (msg.id === 2) finish(windowsFromCodex(msg.result?.rateLimitsByLimitId?.codex || msg.result?.rateLimits, now()));
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'orbit', version: '1' } } });
  });
}

const near = (reading, at) => (reading?.week && Math.abs(reading.at - at) <= NEAR_MS ? reading : null);

// { u0, t0, r0, u1, t1, r1, shared }: percent as a fraction, times in ms, resets in seconds like the Claude windows.
// shared: another Codex run of the bot was active in the same time, so the growth belongs to all of them together.
export function codexMark({ before, after, start, end, shared }) {
  const a = near(before, start), b = near(after, end), out = {};
  const sec = (ms) => (ms ? Math.round(ms / 1000) : null);
  if (a) Object.assign(out, { u0: a.week.used, t0: a.at, r0: sec(a.week.resetsAt) });
  if (b) Object.assign(out, { u1: b.week.used, t1: b.at, r1: sec(b.week.resetsAt) });
  return { ...out, ...(shared ? { shared: true } : {}) };
}

export function createCodexMeter({ ask, fallback = () => null, now = Date.now }) {
  let last = null, asked = 0, pending = null;
  const live = new Map(); // run id -> { start, shared, before }
  async function read(since = now() - FRESH_MS) {
    if (last && last.at >= since) return last;
    if (pending) { await pending; return read(since); }
    if (!last && asked && now() - asked < RETRY_MS) return fallback();
    pending = (async () => {
      asked = now();
      last = await Promise.resolve().then(ask).catch(() => null);
      return last || fallback();
    })().finally(() => { pending = null; });
    return pending;
  }
  return {
    read,
    // What is known right now, without waiting for the CLI; an old reading is asked again in the background.
    peek() {
      if ((!last || now() - last.at > RETRY_MS) && now() - asked > RETRY_MS) void read(now());
      return last || fallback();
    },
    begin(id) {
      const run = { start: now(), shared: live.size > 0, before: read().catch(() => null) };
      for (const other of live.values()) other.shared = true;
      live.set(id, run);
    },
    // The run is over: what the window showed around it. null when begin() was never called.
    async end(id) {
      const run = live.get(id);
      if (!run) return null;
      live.delete(id);
      const end = now();
      const [before, after] = await Promise.all([run.before, read(end).catch(() => null)]);
      return codexMark({ before, after, start: run.start, end, shared: run.shared });
    },
    drop: (id) => live.delete(id),
  };
}
