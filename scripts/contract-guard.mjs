#!/usr/bin/env node
// Claude Code PreToolUse hook for the cloud contractor (src/private/cloud-contract.mjs): every file tool may only touch
// the throwaway folder named by ORBIT_CONTRACT_DIR. Fails closed: with no folder configured, everything is refused.
import fs from 'node:fs';
import path from 'node:path';

const inside = (target, dir) => target === dir || target.startsWith(dir + path.sep);

function realish(target) {
  // Resolve symlinks of the deepest existing part so a link inside the folder cannot lead out of it.
  let current = path.resolve(target), tail = '';
  for (;;) {
    try { return path.join(fs.realpathSync(current), tail); } catch { /* not there yet */ }
    const parent = path.dirname(current);
    if (parent === current) return path.resolve(target);
    tail = path.join(path.basename(current), tail);
    current = parent;
  }
}

export function evaluate(input, dir) {
  const deny = reason => ({ allow: false, message: `Contractor folder only: ${reason}` });
  if (!dir || !path.isAbsolute(dir)) return deny('no folder configured');
  const root = realish(dir);
  const cwd = path.resolve(input?.cwd || dir);
  if (!inside(realish(cwd), root)) return deny('working directory is outside the folder');
  const args = input?.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  for (const [key, value] of Object.entries(args)) {
    if (typeof value !== 'string') continue;
    if (['file_path', 'path', 'notebook_path'].includes(key)) {
      if (!inside(realish(path.resolve(cwd, value)), root)) return deny(`${key} leaves the folder`);
    } else if (['pattern', 'glob'].includes(key)) {
      if (value.split(/[\\/]/).includes('..') || path.isAbsolute(value) && !inside(realish(value.replace(/[*?[{].*$/, '') || '/'), root)) return deny(`${key} leaves the folder`);
    }
  }
  return { allow: true };
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url).pathname)) {
  let raw = '';
  process.stdin.on('data', chunk => { raw += chunk; });
  process.stdin.on('end', () => {
    let verdict;
    try { verdict = evaluate(JSON.parse(raw), process.env.ORBIT_CONTRACT_DIR || ''); } catch { verdict = { allow: false, message: 'Contractor folder only: unreadable tool input' }; }
    if (!verdict.allow) { process.stderr.write(verdict.message + '\n'); process.exit(2); }
    process.exit(0);
  });
}
