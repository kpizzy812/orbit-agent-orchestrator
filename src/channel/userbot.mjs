// Client for the Telegram userbot MCP server (src/toolkit/userbot/tg_mcp.py): one JSON-RPC call per spawn over stdio,
// or a bearer-protected HTTP call to a remote one (TG_MCP_URL). Secrets come from the toolkit env file and are
// handed to the child process only; nothing is logged.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../toolkit/userbot/tg_mcp.py', import.meta.url));

export function parseEnvFile(text) {
  const out = {};
  for (const line of String(text).split('\n')) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m || line.trim().startsWith('#')) continue;
    out[m[1]] = m[2].replace(/^(["'])(.*)\1$/, '$2');
  }
  return out;
}

export function userbotConfig(env = process.env, home = homedir()) {
  const envFile = env.TG_ENV_FILE || join(home, '.config', 'agy-toolkit', 'tg.env');
  const venv = join(home, '.local', 'share', 'agy', 'tg-venv', 'bin', 'python');
  return {
    envFile, python: env.CHANNEL_PYTHON || (existsSync(venv) ? venv : 'python3'),
    configured: Boolean(env.TG_MCP_URL) || existsSync(envFile),
  };
}

export function createUserbot({ env = process.env, home = homedir(), launch = spawn, fetchFn = globalThis.fetch, timeoutMs = 240_000 } = {}) {
  const cfg = userbotConfig(env, home);
  let chain = Promise.resolve();   // one Telegram request at a time: the account's own rate limiter assumes it

  function request(tool, args) {
    return { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: args || {} } };
  }

  function unwrap(reply, tool) {
    const result = reply?.result;
    const text = result?.content?.[0]?.text ?? '';
    if (!result || result.isError) throw new Error(String(text || reply?.error?.message || `${tool} failed`).replace(/^Error:\s*/, '').slice(0, 300));
    try { return JSON.parse(text); } catch { throw new Error(`${tool}: unreadable reply`); }
  }

  async function viaHttp(tool, args) {
    const res = await fetchFn(env.TG_MCP_URL, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${env.TG_MCP_TOKEN || ''}` },
      body: JSON.stringify(request(tool, args)), signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`userbot HTTP ${res.status}`);
    return unwrap(await res.json(), tool);
  }

  function viaStdio(tool, args, extraEnv) {
    return new Promise((resolve, reject) => {
      let fileEnv = {};
      try { fileEnv = existsSync(cfg.envFile) ? parseEnvFile(readFileSync(cfg.envFile, 'utf8')) : {}; } catch { /* reported by the call below */ }
      const childEnv = { ...process.env, ...env, ...fileEnv, ...extraEnv };
      delete childEnv.TG_PUBLISH_CHATS;                       // posting is allowed per call, never inherited
      if (extraEnv?.TG_PUBLISH_CHATS) childEnv.TG_PUBLISH_CHATS = extraEnv.TG_PUBLISH_CHATS;
      let child, done = false;
      const chunks = [];
      const finish = (error, value) => {
        if (done) return;
        done = true; clearTimeout(timer);
        try { child?.kill('SIGKILL'); } catch { /* gone */ }
        error ? reject(error) : resolve(value);
      };
      const timer = setTimeout(() => finish(new Error(`${tool}: timeout`)), timeoutMs);
      try { child = launch(cfg.python, [SCRIPT], { env: childEnv, stdio: ['pipe', 'pipe', 'ignore'] }); }
      catch (e) { return finish(e); }
      child.once('error', finish);
      child.stdout.on('data', (d) => {
        // A media response can span thousands of chunks. Scan each chunk once.
        const chunk = Buffer.from(d);
        const nl = chunk.indexOf(10);
        chunks.push(nl < 0 ? chunk : chunk.subarray(0, nl));
        if (nl < 0) return;
        try { finish(null, unwrap(JSON.parse(Buffer.concat(chunks).toString()), tool)); } catch (e) { finish(e); }
      });
      child.once('close', () => finish(new Error(`${tool}: the userbot exited without an answer`)));
      child.stdin.on('error', () => {});
      child.stdin.end(`${JSON.stringify(request(tool, args))}\n`);
    });
  }

  // extraEnv is only used by publishing: it carries the one channel the account may post to for this call.
  function call(tool, args, extraEnv) {
    const run = () => (env.TG_MCP_URL ? viaHttp(tool, args) : viaStdio(tool, args, extraEnv));
    const next = chain.then(run, run);
    chain = next.catch(() => {});
    return next;
  }

  return { call, configured: cfg.configured, config: cfg };
}
