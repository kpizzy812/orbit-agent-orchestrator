#!/usr/bin/env node
// node scripts/worktree-deps.mjs [folder]: what the bot does for its own worktrees, for one made by hand with `git worktree add`:
// hard-links node_modules from the main copy when the lock file matches and creates the ignored scratch folder.
import fs from 'node:fs';
import { prepareWorktree, worktreeBrief } from '../src/agents/worktree-gc.mjs';

const dir = fs.realpathSync(process.argv[2] || process.cwd());
const info = await prepareWorktree(dir, dir);
if (!info) { console.error(`${dir} is not a linked git worktree`); process.exit(1); }
console.log(worktreeBrief(info));
