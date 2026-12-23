// Names people and agents see. The system is ORBIT; "agy" stays only for the Antigravity provider (its CLI is `agy`).
// Legacy names are still accepted so existing installs, branches and worktrees keep working (docs/rebrand-plan.md).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// MCP server name of the agent bridge (scripts/agent-bridge.mjs): tools show up as mcp__orbit__orchestra_* etc.
export const BRIDGE_SERVER = 'orbit';
// Its old name was "agy-bot". ORBIT_MCP_NAME=agy-bot temporarily restores the old tool names for setups whose hooks or permissions match on them.
export function bridgeServerName(env = process.env) {
  const name = env.ORBIT_MCP_NAME;
  return typeof name === 'string' && /^[a-zA-Z0-9][\w-]{0,39}$/.test(name) ? name : BRIDGE_SERVER;
}

// MCP servers of the open-model toolkit.
export const TOOLKIT_SERVERS = { toolkit: 'orbit-toolkit', browser: 'orbit-browser', telegram: 'orbit-telegram' };
export const BROWSER_TOOL_PREFIXES = ['mcp__orbit-browser__', 'mcp__agy-browser__'];

// Auto-created topic branches: new ones are orbit/topic-<hex>; agy/topic-<hex> from older installs are still recognized.
export const TOPIC_BRANCH_PREFIX = 'orbit/topic-';
export const AUTO_TOPIC_BRANCH = /^(?:orbit|agy)\/topic-[0-9a-f]{16}$/;
export const HIDDEN_BRANCH = /^(?:orbit|agy)\/(?:topic|task)-[0-9a-f]{8,}|^(?:orbit|agy)\/[0-9a-f]{12,}/i;

// Managed worktrees: ORBIT_WORKTREES_DIR (or legacy AGY_WORKTREES_DIR), else ~/.local/share/orbit/worktrees.
// An install that already has ~/.local/share/agy/worktrees (and no orbit one) keeps using it, so open topics do not move.
export function defaultWorktreesRoot(env = process.env) {
  const set = env.ORBIT_WORKTREES_DIR || env.AGY_WORKTREES_DIR;
  if (set) return set;
  const share = path.join(env.HOME || os.homedir(), '.local', 'share');
  const current = path.join(share, 'orbit', 'worktrees');
  const legacy = path.join(share, 'agy', 'worktrees');
  return !fs.existsSync(current) && fs.existsSync(legacy) ? legacy : current;
}

// Operator settings documented as ORBIT_<NAME>; the code reads the legacy AGY_<NAME>. The ORBIT_ value wins and is moved
// to the legacy key, so every env filter keyed on AGY_* (agent scrubs, runner, contractor) keeps working unchanged.
export const OPERATOR_ENV = [
  'WORKTREES_DIR', 'FOREIGN_WORKTREE_SWEEP', 'SYNC_EXCLUDE', 'SYNC_INCLUDE', 'PURGE_TOPIC_THREADS', 'DRAIN_TIMEOUT_MS',
  'WARM_VOICE', 'SETUP_URL', 'SETUP_DOMAIN', 'SETUP_PORT', 'INVITER_ID', 'USERS_FILE', 'GATEWAY_OFFSET_FILE',
  'GATEWAY_UNIT', 'ADMIN_ID', 'ADMIN_DATA_DIR', 'ADMIN_ENV_FILE', 'CODEX_BRIDGE_ENABLED',
];
export function applyEnvAliases(env = process.env) {
  for (const name of OPERATOR_ENV) {
    const key = `ORBIT_${name}`;
    if (env[key] === undefined) continue;
    env[`AGY_${name}`] = env[key];
    delete env[key];
  }
  return env;
}
