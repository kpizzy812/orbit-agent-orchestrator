#!/usr/bin/env node
// Claude Code PreToolUse hook for CLOUD agents: refuses tool calls that touch a sealed private project folder.
// The list of sealed folders is read from the JSON file named by ORBIT_PRIVATE_DIRS_FILE on every call, so a change
// of the owner's choice applies to already running sessions. This is a guard rail against accidents and prompt
// drift, not a sandbox: a determined shell command can still build a path the checker cannot see (docs/private-mode.md).
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { t } from '../src/i18n.mjs';

export function readDirs(file) {
  try {
    const dirs = JSON.parse(fs.readFileSync(file, 'utf8'))?.dirs;
    return Array.isArray(dirs) ? dirs.filter(d => typeof d === 'string' && path.isAbsolute(d)).map(d => path.resolve(d)) : [];
  } catch { return []; }
}

const inside = (target, dir) => target === dir || target.startsWith(dir + path.sep);

// Every string in the tool input (paths, patterns, shell words) is resolved against the working directory.
function words(value, out = []) {
  if (typeof value === 'string') {
    for (const raw of value.split(/[\s"'`;&|<>()=,:]+/)) if (raw) out.push(raw);
  } else if (Array.isArray(value)) value.forEach(item => words(item, out));
  else if (value && typeof value === 'object') Object.values(value).forEach(item => words(item, out));
  return out;
}

export function evaluate(input, dirs) {
  if (!dirs.length) return { allow: true };
  const cwd = path.resolve(input?.cwd || process.cwd());
  const home = os.homedir();
  const candidates = [cwd, ...words(input?.tool_input).map(word => path.resolve(cwd, word.replace(/^~(?=\/|$)/, home)))];
  const hit = dirs.find(dir => candidates.some(candidate => inside(candidate, dir)));
  if (!hit) return { allow: true };
  return { allow: false, message: t('Access denied: {name} is a private project. Cloud agents may not read or change it. Ask the owner to allow cloud access in /private.', { name: path.basename(hit) }) };
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url).pathname)) {
  let raw = '';
  process.stdin.on('data', chunk => { raw += chunk; });
  process.stdin.on('end', () => {
    try {
      const verdict = evaluate(JSON.parse(raw), readDirs(process.env.ORBIT_PRIVATE_DIRS_FILE || ''));
      if (!verdict.allow) { process.stderr.write(verdict.message + '\n'); process.exit(2); }
    } catch { /* an unreadable input must not block ordinary work */ }
    process.exit(0);
  });
}
