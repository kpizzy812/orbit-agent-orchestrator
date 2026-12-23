#!/usr/bin/env node
// Claude Code PreToolUse hook (matcher: Bash). Blocks `git worktree add` outside the managed worktrees root (ORBIT_WORKTREES_DIR) so agents
// cannot litter the projects directory with worktrees; the bot's janitor only manages the dedicated directory.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { t } from '../src/i18n.mjs';
import { defaultWorktreesRoot } from '../src/brand.mjs';
import { diskLowText, diskRoom } from '../src/agents/git-workspaces.mjs';

export function worktreeAddTarget(command) {
  for (const segment of String(command).split(/&&|\|\||;|\n|\|/)) {
    const words = segment.trim().match(/"[^"]*"|'[^']*'|\S+/g)?.map((w) => w.replace(/^["']|["']$/g, ''));
    if (!words) continue;
    // `git` must be the command itself (after env assignments / sudo), not an argument of another command.
    let gi = 0;
    while (gi < words.length && (/^\w+=/.test(words[gi]) || words[gi] === 'sudo' || words[gi] === 'command')) gi++;
    if (!(words[gi] === 'git' || words[gi]?.endsWith('/git'))) continue;
    const wi = words.indexOf('worktree', gi);
    if (wi < 0 || words[wi + 1] !== 'add') continue;
    const rest = words.slice(wi + 2);
    const withValue = new Set(['-b', '-B', '--reason']);
    for (let i = 0; i < rest.length; i++) {
      if (withValue.has(rest[i])) { i++; continue; }
      if (rest[i].startsWith('-')) continue;
      return rest[i];
    }
    return '';
  }
  return null;
}

export function evaluate(command, cwd, root, room = diskRoom({ dir: root })) {
  const target = worktreeAddTarget(command);
  if (target === null) return { allow: true };
  const resolved = path.resolve(cwd, target.replace(/^~(?=\/|$)/, os.homedir()));
  const rootResolved = path.resolve(root);
  if (target && (resolved === rootResolved || resolved.startsWith(rootResolved + path.sep))) {
    return room.ok ? { allow: true } : { allow: false, message: t('{reason} Do not create a worktree now: work in the current folder, or finish and report that the task waits for disk space.', { reason: diskLowText(room) }) };
  }
  return {
    allow: false,
    message: t('Do not create a git worktree outside {root}. Work in the current folder: the bot has already chosen the branch and folder. ', { root: rootResolved }) +
      t('If isolation is really needed, use the path {root}/<project>/<name> and remove the worktree right after the commit and push ', { root: rootResolved }) +
      t('(git worktree remove --force <path>). Do not leave a worktree in the projects folder or in .claude/worktrees.'),
  };
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url).pathname)) {
  let raw = '';
  process.stdin.on('data', (c) => { raw += c; });
  process.stdin.on('end', () => {
    try {
      const input = JSON.parse(raw);
      const command = input?.tool_input?.command || '';
      const root = defaultWorktreesRoot(process.env);
      const verdict = evaluate(command, input?.cwd || process.cwd(), root);
      if (!verdict.allow) { process.stderr.write(verdict.message + '\n'); process.exit(2); }
    } catch {}
    process.exit(0);
  });
}
