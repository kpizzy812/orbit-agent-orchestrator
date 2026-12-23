import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { useWorktreesRoot } from './worktree-root.mjs';
import { worktreeAddTarget, evaluate } from '../scripts/worktree-guard.mjs';
import { createTopicWorktree } from '../src/agents/git-workspaces.mjs';
import { sweepWorktrees } from '../src/agents/worktree-gc.mjs';

const ROOT = '/var/wt';
test('worktreeAddTarget extracts the path from git worktree add variants', () => {
  assert.equal(worktreeAddTarget('git worktree add ../x'), '../x');
  assert.equal(worktreeAddTarget('git -C /repo worktree add -b feat /tmp/y origin/main'), '/tmp/y');
  assert.equal(worktreeAddTarget('cd a && git worktree add --detach "/tmp/z w" HEAD'), '/tmp/z w');
  assert.equal(worktreeAddTarget('git worktree list'), null);
  assert.equal(worktreeAddTarget('echo git worktree add x'), null);
});

test('guard allows managed paths and blocks everything else', () => {
  assert.equal(evaluate('git worktree add /var/wt/p/a -b a', '/repo', ROOT).allow, true);
  assert.equal(evaluate('git worktree list', '/repo', ROOT).allow, true);
  assert.equal(evaluate('git worktree add ../demo-x', '/projects/demo', ROOT).allow, false);
  assert.equal(evaluate('git worktree add .claude/worktrees/x', '/projects/demo', ROOT).allow, false);
  assert.match(evaluate('git worktree add /tmp/x', '/repo', ROOT).message, /\/var\/wt/);
  assert.equal(evaluate('git worktree add /var/wt/../escape', '/repo', ROOT).allow, false);
});

test('guard hook exits 2 for a blocked command and 0 otherwise', () => {
  const script = path.resolve('scripts/worktree-guard.mjs');
  const run = (command) => spawnSync(process.execPath, [script], { input: JSON.stringify({ tool_input: { command }, cwd: '/repo' }), env: { ...process.env, ORBIT_WORKTREES_DIR: ROOT }, encoding: 'utf8' });
  assert.equal(run('git worktree add /tmp/nope').status, 2);
  assert.equal(run('npm test').status, 0);
});

test('foreign sweep removes only clean, pushed, idle worktrees outside the managed dir', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-fw-'));
  useWorktreesRoot(t, path.join(home, 'wt'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const git = (cwd, ...a) => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8' }).trim();
  const remote = path.join(home, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  const repo = path.join(home, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'a.txt'), '1\n');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n');
  git(repo, 'add', '-A');
  git(repo, '-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'init');
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, 'push', '-q', 'origin', 'main');
  const mk = (name, extra) => {
    const dir = path.join(home, name);
    git(repo, 'worktree', 'add', '-q', '-b', name, dir, 'main');
    if (extra) extra(dir);
    return fs.realpathSync(dir);
  };
  const pushed = mk('pushed', (d) => { git(d, 'push', '-q', 'origin', 'pushed'); fs.mkdirSync(path.join(d, 'node_modules')); fs.writeFileSync(path.join(d, 'node_modules', 'x'), '1'); });
  const unpushed = mk('unpushed', (d) => { fs.writeFileSync(path.join(d, 'n.txt'), 'n'); git(d, 'add', '-A'); git(d, '-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'wip'); });
  const dirty = mk('dirty', (d) => { git(d, 'push', '-q', 'origin', 'dirty'); fs.writeFileSync(path.join(d, 'u.txt'), 'u'); });
  const fresh = mk('fresh', (d) => git(d, 'push', '-q', 'origin', 'fresh'));
  const old = new Date(Date.now() - 100 * 3600e3);
  for (const d of [pushed, unpushed, dirty]) {
    fs.utimesSync(d, old, old);
    const gd = fs.readFileSync(path.join(d, '.git'), 'utf8').match(/^gitdir:\s*(.+)$/m)[1].trim();
    for (const f of ['index', 'HEAD']) if (fs.existsSync(path.join(gd, f))) fs.utimesSync(path.join(gd, f), old, old);
  }
  const { removed, skipped } = await sweepWorktrees(repo, { scope: 'foreign', idleMs: 48 * 3600e3 });
  assert.deepEqual(removed.map((r) => r.dir), [pushed]);
  assert.deepEqual(skipped.map((s) => s.dir).sort(), [dirty, unpushed].sort());
  assert.ok(fs.existsSync(fresh) && fs.existsSync(repo));
});
