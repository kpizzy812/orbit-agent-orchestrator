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
// The path as written and with symlinks resolved (of its longest existing part): a link must not hide a sealed folder.
function spellings(target) {
  let current = target; const tail = [];
  for (;;) {
    try { return [...new Set([target, path.join(fs.realpathSync(current), ...tail)])]; } catch { /* not there yet */ }
    const parent = path.dirname(current);
    if (parent === current) return [target];
    tail.unshift(path.basename(current));
    current = parent;
  }
}

// Every string in the tool input (paths, patterns, shell words) is resolved against the working directory.
function words(value, out = []) {
  if (typeof value === 'string') {
    for (const raw of value.split(/[\s"'`;&|<>()=,:]+/)) if (raw) out.push(raw);
  } else if (Array.isArray(value)) value.forEach(item => words(item, out));
  else if (value && typeof value === 'object') Object.values(value).forEach(item => words(item, out));
  return out;
}

// Path fields are taken whole: a folder name may contain spaces, which the word splitter above would cut.
const PATH_FIELDS = ['file_path', 'path', 'notebook_path', 'workdir', 'output'];
const beforeGlob = value => value.replace(/[*?[{].*$/s, '');
// A sealed folder written out in a shell command, quoted or with escaped spaces, absolute or by a name the splitter would cut.
function mentions(command, dir) {
  const plain = command.replace(/\\(.)/gs, '$1');
  const name = path.basename(dir);
  return [dir, ...(/[\s()=,:]/.test(name) ? [name] : [])].some(text => {
    for (let at = plain.indexOf(text); at >= 0; at = plain.indexOf(text, at + 1)) if (!/[\w.-]/.test(plain[at + text.length] || '')) return true;
    return false;
  });
}
// Tools and commands that read everything below a folder: a sealed project inside that folder would be read too.
const RECURSIVE = /(?:^|[\s;&|(])(?:rg|ag|ack|find|fd|tree|tar|zip|rsync)(?:\s|$)|(?:^|[\s;&|(])(?:(?:[ef]?grep|scp|cp)(?=\s)[^;&|\n]*?(?:\s-[a-zA-Z]*[rR]|\s--recursive)|cp(?=\s)[^;&|\n]*?\s(?:-[a-zA-Z]*a|--archive)|ls(?=\s)[^;&|\n]*?\s(?:-[a-zA-Z]*R|--recursive))/;

export function evaluate(input, dirs) {
  if (!dirs.length) return { allow: true };
  dirs = [...new Set(dirs.flatMap(spellings))];
  const cwd = path.resolve(input?.cwd || process.cwd());
  const home = os.homedir();
  const resolve = (word, base = cwd) => path.resolve(base, word.replace(/^~(?=\/|$)/, home));
  const args = input?.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  const command = typeof args.command === 'string' ? args.command : '';
  const spoken = words(command);
  const fields = PATH_FIELDS.filter(key => typeof args[key] === 'string' && args[key]).map(key => args[key]);
  // Glob starts at the fixed part of its pattern, below `path`; Grep at `path`. Without one: the working folder.
  const base = resolve(typeof args.path === 'string' && args.path ? args.path : '.');
  const globRoot = input?.tool_name === 'Glob' && resolve(beforeGlob(String(args.pattern || '')).replace(/[^/]*$/, '') || '.', base);
  const candidates = [...[cwd, ...fields.map(field => resolve(field)), ...spoken.map(word => resolve(word)), ...(globRoot ? [globRoot] : [])].flatMap(spellings),
    ...words(args).map(word => resolve(word))];
  let hit = dirs.find(dir => candidates.some(candidate => inside(candidate, dir)) || mentions(command, dir));
  if (!hit) {
    let roots = input?.tool_name === 'Grep' ? [base] : globRoot ? [globRoot] : [];
    if (RECURSIVE.test(command)) {
      const named = spoken.filter(word => /^(?:[/~]|\.\.?(?:\/|$))/.test(word) || fs.existsSync(resolve(word)));
      roots = named.length ? named.map(word => resolve(word)) : [cwd];
    }
    hit = dirs.find(dir => roots.flatMap(spellings).some(root => inside(dir, root)));
  }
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
