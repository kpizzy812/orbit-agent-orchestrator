// MCP servers of the Vast toolkit, built for Claude Code's --mcp-config.
// Secrets are never written into the config: they are passed as ${VAR} references that Claude Code expands
// from its own environment (so they do not show up in the process list or logs).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TOOLKIT_SERVERS } from '../brand.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const PASS = ['TOOLKIT_PROXIES', 'TOOLKIT_PROXY_FILE', 'TOOLKIT_WORKDIR', 'TOOLKIT_MAX_CALLS', 'TOOLKIT_MAX_BYTES', 'TOOLKIT_TASK_TIMEOUT_MIN',
  'TOOLKIT_PAGE_CHARS', 'TOOLKIT_MAX_TOOL_CHARS', 'TOOLKIT_SEARCH_PROVIDER', 'SEARXNG_URL', 'BRAVE_API_KEY', 'TAVILY_API_KEY'];
const TG_PASS = ['TG_ACCOUNTS_FILE', 'TG_ROTATE', 'TG_REQUIRE_PROXY', 'TG_API_ID', 'TG_API_HASH', 'TG_SESSION_KEY', 'TG_SESSION_FILE', 'TG_ALLOW_WRITE', 'TG_MIN_INTERVAL', 'TG_MAX_PER_MIN',
  'TG_MAX_MESSAGES', 'TG_MAX_STATS_MESSAGES', 'TOOLKIT_PROXIES', 'TOOLKIT_PROXY_FILE', 'TOOLKIT_WORKDIR', 'AGY_TASK_ID'];

const refs = (names, env) => Object.fromEntries(names.filter((n) => env[n]).map((n) => [n, `\${${n}}`]));

export function telegramSessionPath(env = process.env) {
  return env.TG_SESSION_FILE || path.join(env.HOME || os.homedir(), '.config', 'agy-toolkit', 'tg.session.enc');
}

export function toolkitMcpServers(env = process.env) {
  if (env.VAST_TOOLKIT === '0') return {};
  const servers = {
    [TOOLKIT_SERVERS.toolkit]: { command: process.execPath, args: [path.join(here, 'toolkit-mcp.mjs')], env: refs(PASS, env) },
  };
  // Userbot. Remote (separate host, token): TG_MCP_URL + TG_MCP_TOKEN. Local: accounts file or single-account env + session.
  if (env.TG_MCP_URL && env.TG_MCP_TOKEN) {
    servers[TOOLKIT_SERVERS.telegram] = { type: 'http', url: env.TG_MCP_URL, headers: { Authorization: 'Bearer ${TG_MCP_TOKEN}' } };
  } else if (env.TG_SESSION_KEY && (env.TG_ACCOUNTS_FILE ? fs.existsSync(env.TG_ACCOUNTS_FILE) : (env.TG_API_ID && env.TG_API_HASH && fs.existsSync(telegramSessionPath(env))))) {
    servers[TOOLKIT_SERVERS.telegram] = {
      command: env.TOOLKIT_PYTHON || 'python3',
      args: [path.join(here, 'userbot', 'tg_mcp.py')],
      env: refs(TG_PASS, env),
    };
  }
  // Browser: runs on the Vast instance (or another dedicated host), never on the bot's master.
  if (env.BROWSER_MCP_URL) {
    servers[TOOLKIT_SERVERS.browser] = { type: 'http', url: env.BROWSER_MCP_URL, ...(env.BROWSER_MCP_TOKEN ? { headers: { Authorization: 'Bearer ${BROWSER_MCP_TOKEN}' } } : {}) };
  }
  return servers;
}
