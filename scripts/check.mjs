#!/usr/bin/env node
// Syntax-check every shipped script without running it: node --check for JS, bash/sh -n for shell.
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const walk = (dir) => readdirSync(dir).flatMap((name) => {
  const path = join(dir, name);
  if (name === 'node_modules' || name.startsWith('.')) return [];
  return statSync(path).isDirectory() ? walk(path) : [path];
});
const files = ['src', 'runner', 'scripts'].flatMap((d) => walk(join(root, d)));
let failed = 0;
for (const file of files) {
  const [cmd, args] = /\.(mjs|js)$/.test(file) ? [process.execPath, ['--check', file]]
    : file.endsWith('scripts/ag') || /\.sh$/.test(file) ? [/^#!.*bash/.test(readFileSync(file, 'utf8')) ? 'bash' : 'sh', ['-n', file]] : [];
  if (!cmd) continue;
  try { execFileSync(cmd, args, { stdio: 'pipe' }); }
  catch (error) { failed++; console.error(`${relative(root, file)}: ${String(error.stderr || error.message).trim()}`); }
}
if (failed) process.exit(1);
console.log(`syntax ok: ${files.length} files scanned`);
