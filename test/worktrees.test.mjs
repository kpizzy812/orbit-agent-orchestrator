import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { useWorktreesRoot } from './worktree-root.mjs';
import {
  createTopicWorktree, removeTopicWorktree, worktreeList, isLinkedWorktreeDir, isMergedIntoDefault, worktreesRoot,
} from '../src/agents/git-workspaces.mjs';
import { sweepWorktrees } from '../src/agents/worktree-gc.mjs';

function setup(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-wt-'));
  useWorktreesRoot(t, path.join(home, 'wt'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const repo = path.join(home, 'repo');
  fs.mkdirSync(repo);
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
  git(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n.env\ncache/\n*.tsbuildinfo\n');
  fs.writeFileSync(path.join(repo, 'a.txt'), '1\n');
  git(repo, 'add', '-A');
  git(repo, '-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'init');
  return { home, repo, git };
}

test('worktrees live outside the projects dir', async (t) => {
  const { home, repo } = setup(t);
  const dir = await createTopicWorktree(repo, path.join(home, 'projects'), 'demo');
  assert.ok(dir.startsWith(fs.realpathSync(worktreesRoot())));
  assert.equal(isLinkedWorktreeDir(dir), true);
  assert.equal(isLinkedWorktreeDir(repo), false);
});

test('regenerable ignored files (node_modules, build info) do not block removal, local data does', async (t) => {
  const { home, repo } = setup(t);
  const dir = await createTopicWorktree(repo, home, 'demo');
  fs.mkdirSync(path.join(dir, 'node_modules', 'x'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'node_modules', 'x', 'i.js'), 'x');
  fs.writeFileSync(path.join(dir, 'tsconfig.tsbuildinfo'), '{}');
  fs.writeFileSync(path.join(dir, '.env'), 'SECRET=1\n');
  assert.match(removeTopicWorktree(repo, dir), /ignored files.*\.env/);
  assert.ok(fs.existsSync(dir));
  fs.unlinkSync(path.join(dir, '.env'));
  assert.equal(removeTopicWorktree(repo, dir), null);
  assert.equal(fs.existsSync(dir), false);
});

test('sweep removes idle unreferenced worktrees, keeps referenced, recent and dirty ones', async (t) => {
  const { home, repo, git } = setup(t);
  const idle = await createTopicWorktree(repo, home, 'demo');
  const kept = await createTopicWorktree(repo, home, 'demo');
  const recent = await createTopicWorktree(repo, home, 'demo');
  const dirty = await createTopicWorktree(repo, home, 'demo');
  fs.writeFileSync(path.join(dirty, 'new.txt'), 'work\n');
  const old = new Date(Date.now() - 48 * 3600e3);
  for (const d of [idle, kept, dirty]) {
    fs.utimesSync(d, old, old);
    const gitdir = fs.readFileSync(path.join(d, '.git'), 'utf8').match(/^gitdir:\s*(.+)$/m)[1].trim();
    for (const f of ['index', 'HEAD']) if (fs.existsSync(path.join(gitdir, f))) fs.utimesSync(path.join(gitdir, f), old, old);
  }
  const { removed, skipped } = await sweepWorktrees(repo, { keep: new Set([kept]), idleMs: 6 * 3600e3 });
  assert.deepEqual(removed.map((r) => r.dir), [idle]);
  assert.deepEqual(skipped.map((s) => s.dir), [dirty]);
  const left = worktreeList(repo).map((x) => x.dir);
  assert.ok(left.includes(kept) && left.includes(recent) && left.includes(dirty) && !left.includes(idle));
  // auto-named branch of the removed worktree is only deleted when merged into origin's default branch
  assert.match(git(repo, 'branch', '--list', 'orbit/topic-*'), /orbit\/topic-/);
});

test('isMergedIntoDefault needs an origin default branch', (t) => {
  const { repo } = setup(t);
  assert.equal(isMergedIntoDefault(repo, 'main'), false);
});
