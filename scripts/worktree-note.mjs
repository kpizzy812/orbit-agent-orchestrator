#!/usr/bin/env node
// Records the branch of worktrees removed by hand: node scripts/worktree-note.mjs <project folder> <copies folder> <list>
// where the list has one "<folder name> <branch> <commit>" per line. Existing folders and notes are left alone.
import fs from 'node:fs';
import path from 'node:path';
import { noteReleased } from '../src/agents/worktree-gc.mjs';

const [base, copies, list] = process.argv.slice(2);
if (!list) throw new Error('usage: worktree-note.mjs <project folder> <copies folder> <list>');
for (const line of fs.readFileSync(list, 'utf8').split('\n').filter(Boolean)) {
  const [folder, branch, head] = line.trim().split(/\s+/);
  const written = await noteReleased(path.resolve(base), path.join(fs.realpathSync(copies), path.basename(folder)), { branch, head });
  console.log(`${written ? 'recorded' : 'skipped'} ${folder} ${branch}`);
}
