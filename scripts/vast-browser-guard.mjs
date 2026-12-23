#!/usr/bin/env node
// Claude Code PreToolUse hook for the Vast agent's browser tools (matcher: mcp__orbit-browser__.*; the old mcp__agy-browser__ prefix is accepted too).
// Open models tend to loop: navigate to the same URL, snapshot, navigate again, ... (22 repeats in one live run).
// This hook refuses repeats that cannot give new information and caps browser calls in a time window. Tool refusals
// carry an instruction, so the model moves on to the answer. Fails open: any internal error lets the call through.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BROWSER_TOOL_PREFIXES } from '../src/brand.mjs';

export const WINDOW_MS = 10 * 60_000;
export const DEFAULT_MAX_CALLS = 30;
// Calls that only read: they do not change the page, so a snapshot taken before them is still current.
const READ_ONLY = new Set(['browser_snapshot', 'browser_console_messages', 'browser_network_requests', 'browser_find', 'browser_tabs']);

export function normalizeUrl(raw) {
  try {
    const u = new URL(String(raw));
    u.hash = '';
    return u.href.replace(/\/$/, '');
  } catch { return String(raw || '').trim(); }
}

// state: { calls: [timestamps], url: last navigated URL | null, fresh: a snapshot of the current page is in context }
export function evaluate(state, toolName, input, now = Date.now(), { maxCalls = DEFAULT_MAX_CALLS } = {}) {
  const raw = String(toolName || '');
  const prefix = BROWSER_TOOL_PREFIXES.find((p) => raw.startsWith(p));
  const name = prefix ? raw.slice(prefix.length) : raw;
  const next = { calls: (state?.calls || []).filter((t) => now - t < WINDOW_MS), url: state?.url ?? null, fresh: Boolean(state?.fresh) };
  if (next.calls.length >= maxCalls) {
    return { allow: false, state: next, message: `Browser call limit reached (${maxCalls} in ${WINDOW_MS / 60000} minutes). Stop browsing now and answer with what you already have, saying what you could not find.` };
  }
  if (name === 'browser_navigate') {
    const url = normalizeUrl(input?.url);
    if (next.url !== null && url === next.url) {
      return { allow: false, state: next, message: `You are already on ${url}. Navigating again changes nothing: the page title and the snapshot are already in your context. Read them and answer; if the element you look for is not in the snapshot, it is not exposed on this page, so report that.` };
    }
    next.calls.push(now); next.url = url; next.fresh = false;
    return { allow: true, state: next };
  }
  if (name === 'browser_snapshot') {
    // A snapshot of a sub-element (target/ref) is a different read; only an identical full-page repeat is refused.
    const full = !input?.target && !input?.ref && !input?.selector;
    if (full && next.fresh) {
      return { allow: false, state: next, message: 'The page has not changed since your last full browser_snapshot; its text is still in your context. Use it. If what you need is not there, the page does not expose it: answer from what you have and say so.' };
    }
    next.calls.push(now); if (full) next.fresh = true;
    return { allow: true, state: next };
  }
  next.calls.push(now);
  if (!READ_ONLY.has(name)) next.fresh = false; // click, type, press_key, ...: the page may have changed
  return { allow: true, state: next };
}

function stateFile(sessionId) {
  const dir = path.join(process.env.AGY_BROWSER_GUARD_DIR || os.tmpdir(), `agy-vast-browser-${process.getuid?.() ?? 'u'}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return path.join(dir, `${String(sessionId || 'default').replace(/[^\w.-]/g, '_').slice(0, 80)}.json`);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url).pathname)) {
  let raw = '';
  process.stdin.on('data', (c) => { raw += c; });
  process.stdin.on('end', () => {
    try {
      const input = JSON.parse(raw);
      const file = stateFile(input.session_id);
      let state = {};
      try { state = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
      const max = Number(process.env.VAST_BROWSER_MAX_CALLS) || DEFAULT_MAX_CALLS;
      const verdict = evaluate(state, input.tool_name, input.tool_input, Date.now(), { maxCalls: max });
      fs.writeFileSync(file, JSON.stringify(verdict.state), { mode: 0o600 });
      if (!verdict.allow) { process.stderr.write(verdict.message + '\n'); process.exit(2); }
    } catch {}
    process.exit(0);
  });
}
