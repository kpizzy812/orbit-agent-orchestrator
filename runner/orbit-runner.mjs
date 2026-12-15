#!/usr/bin/env node
// Orbit runner: runs on YOUR server. Zero dependencies, Node >= 22.
// It only makes outbound HTTPS requests to the gateway. It never listens on a port.
//   orbit-runner enroll <gateway-url> <code>   exchange the one-time code for a token
//   orbit-runner run                           connect, host your orchestrator and execute jobs
//   orbit-runner doctor                        check agents and config
//   orbit-runner revoke-local                  forget the token on this machine
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
// The runner ships standalone; the i18n module is only present in a full checkout (English otherwise).
const { t } = await import('../src/i18n.mjs').catch(() => ({ t: (text, params) => (params ? text.replace(/\{(\w+)\}/g, (m, k) => (k in params ? String(params[k]) : m)) : text) }));

const CONFIG_DIR = process.env.ORBIT_RUNNER_HOME || join(homedir(), '.config', 'orbit-runner');
const CONFIG = join(CONFIG_DIR, 'config.json');
// A prompt that starts with '-' must never be parsed as a CLI option (e.g. --settings=..., -c sandbox=...).
const asText = (p) => (String(p).startsWith('-') ? ` ${p}` : String(p));
export const AGENT_CMDS = {
  claude: (p) => ['claude', ['-p', asText(p)]],
  codex: (p) => ['codex', ['exec', '--', asText(p)]],
  gemini: (p) => ['gemini', ['-p', asText(p)]],
  agy: (p) => ['agy', ['-p', asText(p)]],
};
export const VERSION = '0.2.1';
const HERE = dirname(fileURLToPath(import.meta.url));
const FLUSH_MS = 700, MAX_BATCH = 64 * 1024, HEARTBEAT_MS = 20_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const napUnref = (ms) => new Promise((r) => setTimeout(r, ms).unref());

export const loadConfig = () => JSON.parse(readFileSync(CONFIG, 'utf8'));
export function saveConfig(cfg) {
  mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  writeFileSync(CONFIG, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  chmodSync(CONFIG, 0o600);
}
export const detectAgents = (which = (b) => spawnSync('sh', ['-c', `command -v ${b}`]).status === 0) =>
  Object.keys(AGENT_CMDS).filter((a) => which(AGENT_CMDS[a]('')[0]));

// Where the orchestrator app (bot.mjs, same code as the self-hosted bot) lives on this machine:
// ORBIT_APP_DIR, the repo this runner belongs to, or the copy the installer unpacked next to it.
export function findAppDir(env = process.env) {
  for (const d of [env.ORBIT_APP_DIR, join(HERE, '..'), join(HERE, 'app')]) {
    if (d && existsSync(join(d, 'src', 'bot', 'bot.mjs'))) return resolve(d);
  }
  return null;
}

// Login check by presence only. Values are never read into the report, only yes/no/unknown leaves the machine.
export function agentLogins({ env = process.env, home = homedir(), exists = existsSync, which, read = readFileSync } = {}) {
  const found = detectAgents(which);
  let saved = '';
  try { saved = String(read(join(home, '.local', 'share', 'agy-bot', 'credentials.env'))); } catch {}
  const has = (key) => Boolean(env[key]) || new RegExp(`^${key}=.+`, 'm').test(saved);
  const checks = {
    claude: () => has('CLAUDE_CODE_OAUTH_TOKEN') || has('ANTHROPIC_API_KEY') ||
      exists(join(env.CLAUDE_CONFIG_DIR || join(home, '.claude'), '.credentials.json')) ? 'yes' : process.platform === 'darwin' ? 'unknown' : 'no',
    codex: () => has('OPENAI_API_KEY') || exists(join(env.CODEX_HOME || join(home, '.codex'), 'auth.json')) ? 'yes' : 'no',
    gemini: () => has('GEMINI_API_KEY') || exists(join(home, '.gemini', 'oauth_creds.json')) ? 'yes' : 'no',
    agy: () => 'unknown',
  };
  return Object.keys(AGENT_CMDS).map((id) => ({ id, found: found.includes(id), loggedIn: found.includes(id) ? checks[id]() : 'no' }));
}

// A job may only touch a project folder inside projectsDir (no .., no symlink escape).
export function resolveProject(projectsDir, name) {
  if (!/^[\w][\w.-]{0,79}$/.test(name)) throw new Error('bad project name');
  const root = realpathSync(projectsDir);
  const dir = realpathSync(resolve(root, name));
  if (dir !== join(root, name) || !dir.startsWith(root + sep)) throw new Error('project outside projects dir');
  return dir;
}

async function call(cfg, op, body, { fetchImpl = fetch, signal } = {}) {
  const res = await fetchImpl(`${cfg.gateway}/v1/runner/${op}`, {
    method: 'POST', signal, redirect: 'error',
    headers: { 'content-type': 'application/json', ...(cfg.token ? { authorization: `Bearer ${cfg.token}` } : {}) },
    body: JSON.stringify(body || {}),
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) { const e = new Error(data.error || 'unauthorized'); e.revoked = true; throw e; }
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

export async function enroll(gateway, code, deps = {}) {
  const cfg = { gateway: gateway.replace(/\/+$/, '') };
  if (!/^https:\/\//.test(cfg.gateway) && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(cfg.gateway)) throw new Error('gateway must be https');
  const out = await call(cfg, 'enroll', { code, name: process.env.HOSTNAME || 'vps', agents: deps.agents || detectAgents() }, deps);
  const full = { ...cfg, token: out.token, runnerId: out.runnerId, tenantId: out.tenantId, projectsDir: process.env.ORBIT_PROJECTS_DIR || join(homedir(), 'projects') };
  (deps.save || saveConfig)(full);
  return full;
}

// Runs one job. Output is buffered and resent until the gateway acknowledges it, so a dropped
// connection delays the stream but never loses or duplicates it.
export async function runJob(cfg, job, { fetchImpl = fetch, spawnImpl = spawn, env = process.env, onChild } = {}) {
  const pending = []; let seq = 0, final = null, timer = null, flushing = false, cancelled = false, child;
  const push = (stream, text) => { for (let i = 0; i < text.length; i += MAX_BATCH) pending.push({ seq: seq++, stream, text: text.slice(i, i + MAX_BATCH) }); };
  async function flush() {
    if (flushing) return; flushing = true;
    try {
      while (pending.length || final) {
        const ack = await call(cfg, 'events', { jobId: job.id, events: pending.slice(0, 50), final: pending.length <= 50 ? final : null }, { fetchImpl });
        while (pending.length && pending[0].seq < ack.ack) pending.shift();
        if (ack.cancel && !cancelled) { cancelled = true; child?.kill('SIGTERM'); }
        if (final && !pending.length) break;
      }
    } finally { flushing = false; }
  }
  const tick = () => flush().catch((e) => { if (e.revoked) child?.kill('SIGKILL'); });
  timer = setInterval(tick, FLUSH_MS); timer.unref?.();
  try {
    const cwd = resolveProject(cfg.projectsDir, job.project);
    if (!Object.hasOwn(AGENT_CMDS, job.agent)) throw new Error('unknown agent');
    const [bin, args] = AGENT_CMDS[job.agent](job.prompt);
    child = spawnImpl(bin, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    onChild?.(child);
    child.stdout.on('data', (d) => push('stdout', String(d)));
    child.stderr.on('data', (d) => push('stderr', String(d)));
    const code = await new Promise((res) => { child.on('error', (e) => { push('stderr', `spawn failed: ${e.message}\n`); res(127); }); child.on('close', (c) => res(c ?? 1)); });
    final = { exitCode: code, cancelled };
  } catch (e) {
    push('stderr', `${e.message}\n`); final = { exitCode: 126, cancelled };
  }
  clearInterval(timer);
  for (let attempt = 0; attempt < 20 && !cfg.dead; attempt++) {
    try { await flush(); return final; } catch (e) { if (e.revoked) throw e; await napUnref(Math.min(30_000, 500 * 2 ** attempt)); }
  }
  return final;
}

// Hosts the tenant's orchestrator: the same bot.mjs as a self-hosted install, started in worker
// mode. The gateway only relays Telegram: updates arrive through poll, the bot's Telegram calls go
// out through /tg. LLM turns, memory, timers and SOUL stay in this machine's data dir.
export function createOrchestratorHost(cfg, { spawnImpl = spawn, fetchImpl = fetch, appDir = findAppDir(), env = process.env,
  agents = () => detectAgents(), maxRestarts = 5, retryAfterMs = 5 * 60_000 } = {}) {
  let child = null, timer = null, stopped = false, restarts = 0, notifiedAt = 0;
  let state = 'starting', error = null;
  if (!appDir) { state = 'disabled'; error = 'orchestrator app not found, set ORBIT_APP_DIR'; }
  else if (!/^[1-9]\d{0,15}$/.test(String(cfg.tenantId || ''))) { state = 'disabled'; error = 'runner enrolled without a Telegram tenant, run enroll again'; }

  const tg = (method, payload) => call(cfg, 'tg', { method, payload }, { fetchImpl }).then((r) => r.result);
  function childEnv() {
    const e = Object.fromEntries(Object.entries(env).filter(([k]) => !/^ORBIT_|^BOT_TOKEN$|^AGY_ADMIN/.test(k)));
    return { ...e, AGY_WORKER_MODE: '1', OWNER_ID: String(cfg.tenantId), PROJECTS_DIR: cfg.projectsDir,
      DEFAULT_AGENT: env.DEFAULT_AGENT || agents()[0] || 'claude', AGY_FOREIGN_WORKTREE_SWEEP: '0',
      CLAUDE_EXTRA_ARGS: env.CLAUDE_EXTRA_ARGS ?? '--permission-mode acceptEdits',
      GEMINI_EXTRA_ARGS: env.GEMINI_EXTRA_ARGS ?? '--approval-mode default' };
  }
  // Tell the owner in their own chat when the orchestrator cannot run. At most once per 10 minutes.
  function notify() {
    if (Date.now() - notifiedAt < 10 * 60_000 || cfg.dead) return;
    notifiedAt = Date.now();
    tg('sendMessage', { chat_id: Number(cfg.tenantId), text: t('⚠️ The orchestrator on your server is not starting{detail}. Messages were not processed. Check /doctor and the log: journalctl --user -u orbit-runner', { detail: error ? t(' ({error})', { error: error.slice(0, 160) }) : '' }) }).catch(() => {});
  }
  async function relay(c, m) {
    if (m?.type !== 'request' || !Number.isSafeInteger(m.id)) return;
    try {
      const result = await tg(m.method, m.payload);
      if (c.connected) c.send({ type: 'response', id: m.id, result });
    } catch (e) {
      if (c.connected) c.send({ type: 'response', id: m.id, error: e.message || 'gateway request failed' });
    }
  }
  function start() {
    if (stopped || state === 'disabled') return;
    let stderr = '';
    const c = spawnImpl(process.execPath, [join(appDir, 'src', 'bot', 'bot.mjs')], { cwd: env.HOME || homedir(), env: childEnv(), stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    child = c; state = 'running'; error = null;
    c.stderr?.on('data', (d) => { stderr = (stderr + d).slice(-2000); });
    c.on('message', (m) => { relay(c, m); });
    c.on('error', (e) => { error = e.message; });
    c.on('exit', (code, signal) => {
      if (child === c) child = null;
      if (stopped) { state = 'stopped'; return; }
      const last = stderr.trim().split('\n').at(-1) || '';
      error = `exited ${code ?? signal}${last ? `: ${last.slice(0, 120)}` : ''}`;
      if (++restarts > maxRestarts) {
        state = 'crashed'; notify();
        timer = setTimeout(() => { restarts = 0; start(); }, retryAfterMs); timer.unref?.();
        return;
      }
      state = 'restarting';
      timer = setTimeout(start, Math.min(30_000, 500 * 2 ** restarts)); timer.unref?.();
    });
    setTimeout(() => { if (child === c) restarts = 0; }, 60_000).unref?.();
  }
  return {
    start,
    deliver(update) {
      if (state === 'disabled' || state === 'crashed') { notify(); return false; }
      if (!child?.connected || stopped) return false;
      // Leave undelivered updates in the gateway inbox. A false send() return can mean backpressure.
      return new Promise(resolve => child.send({ type: 'update', update }, error => resolve(!error)));
    },
    status: () => ({ state, error }),
    // SIGTERM lets the bot stop its own agent processes; SIGKILL follows if it does not exit.
    stop(signal = 'SIGTERM') {
      stopped = true; clearTimeout(timer);
      const c = child; c?.kill(signal);
      if (c && signal !== 'SIGKILL') setTimeout(() => { if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL'); }, 5000).unref?.();
    },
  };
}

export async function runLoop(cfg, deps = {}) {
  const running = new Map(); let backoff = 1000, ack = 0;
  const stop = deps.signal;
  const host = deps.host === undefined ? createOrchestratorHost(cfg, deps) : deps.host;
  host?.start();
  let logins = null, loginsAt = 0;
  const beat = () => {
    if (!logins || Date.now() - loginsAt > 5 * 60_000) { logins = (deps.agentLogins || agentLogins)(); loginsAt = Date.now(); }
    return call(cfg, 'heartbeat', { status: { version: VERSION, agents: logins, orchestrator: host?.status() || { state: 'disabled' } } }, deps).catch(() => {});
  };
  await beat();
  const hb = setInterval(beat, deps.heartbeatMs || HEARTBEAT_MS); hb.unref?.();
  try {
    while (!stop?.aborted) {
      try {
        const out = await call(cfg, 'poll', { waitMs: 25_000, ack }, deps);
        backoff = 1000;
        for (const id of out.cancel || []) running.get(id)?.kill('SIGTERM');
        if (out.job) {
          runJob(cfg, out.job, { ...deps, onChild: (c) => running.set(out.job.id, c) })
            .catch(() => {}).finally(() => running.delete(out.job.id));
        }
        for (const u of out.updates || []) {
          if (u.seq <= ack) continue;
          if (!await host?.deliver(u.update)) {
            await (deps.sleep || sleep)(1000);
            break;
          }
          ack = u.seq;
        }
      } catch (e) {
        if (e.revoked) {
          cfg.dead = true; host?.stop();
          for (const c of running.values()) c.kill('SIGKILL');
          (deps.forget || forgetLocal)(); return 'revoked';
        }
        await (deps.sleep || sleep)(backoff); backoff = Math.min(backoff * 2, 60_000);
      }
    }
  } finally { clearInterval(hb); }
  host?.stop();
  return 'stopped';
}
export function forgetLocal() { rmSync(CONFIG, { force: true }); }

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const [cmd, a, b] = process.argv.slice(2);
  try {
    // The code may come from the environment so it never shows up in `ps` output.
    if (cmd === 'enroll') { await enroll(a, b || process.env.ORBIT_ENROLL_CODE || ''); console.log('Enrolled. Run: orbit-runner run'); }
    else if (cmd === 'run') { const r = await runLoop(loadConfig()); console.log(r === 'revoked' ? 'Access revoked; token removed.' : 'stopped'); }
    else if (cmd === 'doctor') {
      const cfg = existsSync(CONFIG) ? loadConfig() : null;
      const app = findAppDir();
      console.log(`orbit-runner ${VERSION}, node ${process.version}\nconfig ${cfg ? 'ok' : 'MISSING (run enroll)'}`);
      for (const a of agentLogins()) console.log(`agent ${a.id}: ${a.found ? `found, logged in: ${a.loggedIn}` : 'not found'}`);
      console.log(`orchestrator app ${app ? `ok (${app})` : 'MISSING: agent jobs only, set ORBIT_APP_DIR'}`);
      if (cfg) console.log(`projects dir ${existsSync(cfg.projectsDir) ? 'ok' : 'MISSING ' + cfg.projectsDir}\ntenant ${cfg.tenantId ? 'ok' : 'MISSING (enroll again)'}`);
    } else if (cmd === 'revoke-local') { forgetLocal(); console.log('Local token removed. Also run /disconnect in the bot.'); }
    else { console.log('usage: orbit-runner enroll <gateway> <code> | run | doctor | revoke-local'); process.exitCode = 2; }
  } catch (e) { console.error(e.message); process.exitCode = 1; }
}
