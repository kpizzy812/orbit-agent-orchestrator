// Worktrees of large projects: judged by progress, one at a time, retried once, nothing half-made left behind.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { useWorktreesRoot } from './worktree-root.mjs';
import { createTopicWorktree, discardUnfinishedWorktrees, selectBranch, worktreeList, worktreesRoot } from '../src/agents/git-workspaces.mjs';

function setup(t, files = 1) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wt-make-')));
  useWorktreesRoot(t, path.join(home, 'wt'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const repo = path.join(home, 'repo');
  fs.mkdirSync(repo);
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
  git(repo, 'init', '-q', '-b', 'main');
  for (let i = 0; i < files; i++) fs.writeFileSync(path.join(repo, `f${i}.txt`), `${i}\n`);
  git(repo, 'add', '-A');
  git(repo, '-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'init');
  // A stand-in for a slow git: behaves by the script, everything else goes to the real one.
  const fake = (script) => {
    const bin = path.join(home, 'git-fake');
    fs.writeFileSync(bin, `#!/bin/bash\nD=${home}\ncase " $* " in *" checkout "*) ;; *) exec git "$@";; esac\n${script}\n`, { mode: 0o755 });
    return bin;
  };
  return { home, repo, git, fake };
}
const branches = (git, repo) => git(repo, 'branch', '--format=%(refname:short)').split('\n');
const leftovers = () => fs.readdirSync(worktreesRoot(), { recursive: true }).filter((n) => !['demo', '.creating'].includes(n));

test('a slow copy is not cut off while git makes progress, although it takes longer than the silence allowed', async (t) => {
  const { repo, git, fake } = setup(t, 3);
  const seen = [];
  const gitBin = fake('for i in 1 2 3 4 5 6; do echo "Updating files: $((i*15))% ($i/6)" >&2; sleep 0.25; done\nexec git "$@"');
  const dir = await createTopicWorktree(repo, null, 'demo', { gitBin, stallMs: 900, onProgress: (p) => seen.push(p) });
  assert.equal(git(dir, 'status', '--porcelain'), '');
  assert.ok(fs.existsSync(path.join(dir, 'f2.txt')));
  assert.deepEqual(seen.slice(0, 3), [15, 30, 45]);
});

test('a stalled copy is removed and made again', async (t) => {
  const { repo, git, fake } = setup(t, 3);
  const gitBin = fake('if [ ! -e $D/once ]; then touch $D/once; echo "Updating files: 47% (1/3)" >&2; exec sleep 30; fi\nexec git "$@"');
  const dir = await createTopicWorktree(repo, null, 'demo', { gitBin, stallMs: 400 });
  assert.equal(git(dir, 'status', '--porcelain'), '');
  assert.equal(worktreeList(repo).length, 2, 'only the finished copy is registered');
  assert.equal(branches(git, repo).length, 2);
  assert.equal(fs.readdirSync(path.join(worktreesRoot(), 'demo')).length, 1);
});

test('two failures end in one readable error and leave no folder, record, branch or note', async (t) => {
  const { repo, git, fake } = setup(t, 3);
  const gitBin = fake('printf "Updating files: 10%%\\rUpdating files: 47%%\\n" >&2; echo "fatal: disk trouble" >&2; exit 128');
  await assert.rejects(createTopicWorktree(repo, null, 'demo', { gitBin }), (e) => /fatal: disk trouble/.test(e.message) && !/10%/.test(e.message));
  assert.equal(worktreeList(repo).length, 1);
  assert.deepEqual(branches(git, repo), ['main']);
  assert.deepEqual(leftovers(), []);
});

test('several requests at once are served one after another; one given up while waiting makes nothing', async (t) => {
  const { home, repo, fake } = setup(t, 3);
  const gitBin = fake('echo start >> $D/log; sleep 0.15; git "$@"; c=$?; echo end >> $D/log; exit $c');
  let gone = false;
  const all = [1, 2, 3].map(() => createTopicWorktree(repo, null, 'demo', { gitBin }));
  const dropped = createTopicWorktree(repo, null, 'demo', { gitBin, cancelled: () => gone });
  gone = true;
  assert.equal(new Set(await Promise.all(all)).size, 3);
  assert.equal(await dropped, null);
  assert.equal(fs.readFileSync(path.join(home, 'log'), 'utf8'), 'start\nend\n'.repeat(3));
  assert.equal(worktreeList(repo).length, 4);
});

test('the event loop stays free while a copy is made', async (t) => {
  const { repo, fake } = setup(t, 3);
  const gitBin = fake('sleep 0.4; exec git "$@"');
  let ticks = 0;
  const timer = setInterval(() => ticks++, 20);
  await createTopicWorktree(repo, null, 'demo', { gitBin });
  clearInterval(timer);
  assert.ok(ticks >= 8, `only ${ticks} ticks`);
});

test('after a crash the half-made copy goes away; finished copies and a copy another live process makes stay', async (t) => {
  const { repo, git } = setup(t, 3);
  const done = await createTopicWorktree(repo, null, 'demo');
  fs.writeFileSync(path.join(done, 'work.txt'), 'uncommitted');
  const head = git(repo, 'rev-parse', 'HEAD');
  const half = (name, pid) => {
    const target = path.join(worktreesRoot(), 'demo', name);
    git(repo, 'worktree', 'add', '-q', '--no-checkout', '-b', name, target);
    fs.writeFileSync(path.join(worktreesRoot(), '.creating', `demo--${name}.json`), JSON.stringify({ pid, base: repo, target, branch: name, head }));
    return target;
  };
  const dead = half('dead', 2 ** 22 + 5), alive = half('alive', process.ppid);
  assert.deepEqual(await discardUnfinishedWorktrees(), [dead]);
  assert.equal(fs.existsSync(dead), false);
  assert.equal(fs.existsSync(alive), true);
  assert.ok(fs.existsSync(path.join(done, 'work.txt')));
  assert.deepEqual(branches(git, repo).filter((b) => ['dead', 'alive'].includes(b)), ['alive']);
  // A note that points outside the worktrees folder removes nothing.
  fs.writeFileSync(path.join(worktreesRoot(), '.creating', 'demo--evil.json'), JSON.stringify({ pid: 2 ** 22 + 5, base: repo, target: repo }));
  await discardUnfinishedWorktrees();
  assert.ok(fs.existsSync(path.join(repo, 'f0.txt')));
});

test('an existing branch opens in its own copy and survives a failed attempt', async (t) => {
  const { repo, git } = setup(t, 3);
  git(repo, 'branch', 'feature');
  const dir = await selectBranch(repo, null, 'demo', 'feature');
  assert.equal(git(dir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'feature');
  assert.equal(await selectBranch(repo, null, 'demo', 'feature'), dir);
});

// ---- Found by the independent review of the night shift ----
test('the same new branch asked for twice: the second request fails and does not delete the branch of the first', async (t) => {
  const { home, repo, git } = setup(t, 3);
  git(home, 'clone', '-q', '--bare', repo, path.join(home, 'origin.git'));
  git(repo, 'remote', 'add', 'origin', path.join(home, 'origin.git'));
  const [first, second] = await Promise.allSettled([1, 2].map(() => selectBranch(repo, null, 'demo', 'feature', true)));
  assert.equal(first.status, 'fulfilled');
  assert.equal(second.status, 'rejected');
  assert.equal(git(first.value, 'rev-parse', '--verify', 'refs/heads/feature').length, 40);
  assert.equal(worktreeList(repo).length, 2);
});

test('a note left beside a finished copy does not cost the work in it', async (t) => {
  const { repo, git } = setup(t, 3);
  const note = (dir, extra = {}) => fs.writeFileSync(path.join(worktreesRoot(), '.creating', `demo--${path.basename(dir)}.json`),
    JSON.stringify({ pid: 2 ** 22 + 5, base: repo, target: dir, branch: git(dir, 'rev-parse', '--abbrev-ref', 'HEAD'), head: git(repo, 'rev-parse', 'HEAD'), ...extra }));
  const edited = await createTopicWorktree(repo, null, 'demo'), committed = await createTopicWorktree(repo, null, 'demo');
  fs.writeFileSync(path.join(edited, 'new.txt'), 'work');
  fs.writeFileSync(path.join(committed, 'new.txt'), 'work');
  git(committed, 'add', '.');
  git(committed, '-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'work');
  note(edited);
  note(committed);
  // A note may only speak about the folder it is named after.
  fs.writeFileSync(path.join(worktreesRoot(), '.creating', 'demo--other.json'), JSON.stringify({ pid: 2 ** 22 + 5, base: repo, target: edited }));
  assert.deepEqual(await discardUnfinishedWorktrees(), []);
  assert.ok(fs.existsSync(path.join(edited, 'new.txt')) && fs.existsSync(path.join(committed, 'new.txt')));
  assert.deepEqual(fs.readdirSync(path.join(worktreesRoot(), '.creating')), []);
});

test('a half-made copy of a project with left-out folders is still recognised after a crash', async (t) => {
  const { repo, git } = setup(t, 3);
  await createTopicWorktree(repo, null, 'demo');
  const target = path.join(worktreesRoot(), 'demo', 'half');
  git(repo, 'worktree', 'add', '-q', '--no-checkout', '-b', 'half', target);
  git(target, 'sparse-checkout', 'set', '--no-cone', '/*', '!/f0.txt');
  fs.writeFileSync(path.join(target, 'f1.txt'), '1\n'); // git had written one of the files
  fs.writeFileSync(path.join(worktreesRoot(), '.creating', 'demo--half.json'), JSON.stringify({ pid: 2 ** 22 + 5, base: repo, target, branch: 'half', head: git(repo, 'rev-parse', 'HEAD') }));
  assert.deepEqual(await discardUnfinishedWorktrees(), [target]);
});
