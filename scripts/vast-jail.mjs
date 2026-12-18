#!/usr/bin/env node
// Claude Code PreToolUse hook for the Vast agent: folder allow-list + secret deny-list (src/toolkit/jail.mjs).
// Fails CLOSED: an unreadable hook input blocks the call (unlike private-guard, this agent is not trusted).
import { evaluate, jailContext } from '../src/toolkit/jail.mjs';

let raw = '';
process.stdin.on('data', (c) => { raw += c; });
process.stdin.on('end', () => {
  let verdict;
  try {
    const input = JSON.parse(raw);
    verdict = evaluate(input, jailContext(process.env, input.cwd || process.cwd()));
  } catch { verdict = { allow: false, message: 'Access denied: the jail could not read the tool call.' }; }
  if (!verdict.allow) { process.stderr.write(verdict.message + '\n'); process.exit(2); }
  process.exit(0);
});
