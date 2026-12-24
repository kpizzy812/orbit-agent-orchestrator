import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
process.env.ORBIT_LANG = 'en';
process.env.ORBIT_DISK_MIN_FREE_GB = '0';
const { createTopicWorktree, diskRoom, selectBranch, worktreeList } = await import('../src/agents/git-workspaces.mjs');
const { inspectWorktree, prepareWorktree, reclaimWorktree, reclaimedWorktree, restoreWorktree, sweepWorktrees, worktreeBrief } = await import('../src/agents/worktree-gc.mjs');
const { evaluate } = await import('../scripts/worktree-guard.mjs');

const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const read = (file) => fs.readFileSync(file, 'utf8');
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'user.name=T', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8' }).trim();
const status = (dir) => git(dir, 'status', '--porcelain');
const lock = (version) => JSON.stringify({ lockfileVersion: 3, packages: { '': { name: 'demo' }, 'node_modules/dep': { version }, 'node_modules/mac-only': { version: '1.0.0', optional: true } } });

function setup(t, ignore = 'node_modules/\n.env\ndata/\n') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-gc-'));
  process.env.ORBIT_WORKTREES_DIR = path.join(home, 'wt');
  t.after(() => { delete process.env.ORBIT_WORKTREES_DIR; fs.rmSync(home, { recursive: true, force: true }); });
  const repo = path.join(home, 'repo');
  write(path.join(repo, '.gitignore'), ignore);
  write(path.join(repo, 'package.json'), '{"name":"demo","workspaces":["packages/*"]}');
  write(path.join(repo, 'package-lock.json'), lock('1.0.0'));
  write(path.join(repo, 'packages/a/package.json'), '{"name":"a","version":"1.0.0"}');
  write(path.join(repo, 'packages/a/index.js'), 'main copy');
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'init');
  // What `npm install` leaves in the main copy, plus a tool cache.
  const modules = path.join(repo, 'node_modules');
  write(path.join(modules, 'dep/index.js'), 'dep 1');
  write(path.join(modules, 'dep/package.json'), '{"name":"dep","version":"1.0.0"}');
  write(path.join(modules, '.package-lock.json'), JSON.stringify({ packages: { 'node_modules/dep': { version: '1.0.0' } } }));
  write(path.join(modules, '.vite/big'), 'cache');
  fs.symlinkSync('../packages/a', path.join(modules, 'a'));
  return { home, repo: fs.realpathSync(repo), modules };
}
const inode = (file) => fs.statSync(file).ino;

test('dependencies are hard-linked when the lock file matches; the main copy survives changes in the worktree', async (t) => {
  const { repo, modules } = setup(t);
  const dir = await createTopicWorktree(repo, null, 'demo');
  const info = await prepareWorktree(repo, dir);
  assert.deepEqual([info.linked, info.install, info.tmp], [['.'], [], 'tmp']);
  const mine = path.join(dir, 'node_modules');
  assert.equal(inode(path.join(mine, 'dep/index.js')), inode(path.join(modules, 'dep/index.js'))); // no second copy on disk
  assert.equal(fs.existsSync(path.join(mine, '.vite')), false); // tool caches stay behind
  assert.equal(status(dir), '');
  // Workspace links lead to this worktree's sources, not to the main copy.
  fs.writeFileSync(path.join(dir, 'packages/a/index.js'), 'changed');
  assert.equal(read(path.join(mine, 'a/index.js')), 'changed');
  // State files are rewritten in place by package managers, packages are replaced: neither reaches the main copy.
  fs.writeFileSync(path.join(mine, '.package-lock.json'), '{}');
  assert.match(read(path.join(modules, '.package-lock.json')), /1\.0\.0/);
  fs.rmSync(mine, { recursive: true });
  assert.equal(read(path.join(modules, 'dep/index.js')), 'dep 1');
  // Prepared once: what the session did with node_modules later is not undone.
  await prepareWorktree(repo, dir);
  assert.equal(fs.existsSync(mine), false);
  assert.match(worktreeBrief(info), /tmp\/ inside this folder.*hard-linked/);
  assert.equal(await prepareWorktree(repo, repo), null);
});

test('a different lock file or an incomplete main copy is not linked: the brief names the cached install command', async (t) => {
  const { repo, modules } = setup(t);
  git(repo, 'checkout', '-qb', 'newer');
  write(path.join(repo, 'package-lock.json'), lock('2.0.0'));
  git(repo, 'commit', '-qam', 'bump');
  git(repo, 'checkout', '-q', 'main');
  const newer = await selectBranch(repo, null, 'demo', 'newer');
  const info = await prepareWorktree(repo, newer);
  assert.deepEqual(info.linked, []);
  assert.deepEqual(info.install.map((x) => x.dir), ['.']);
  assert.match(worktreeBrief(info), /npm ci --prefer-offline/);
  assert.equal(fs.existsSync(path.join(newer, 'node_modules')), false);
  // The lock file is the same, but node_modules of the main copy was installed from another one.
  write(path.join(modules, '.package-lock.json'), JSON.stringify({ packages: { 'node_modules/dep': { version: '0.9.0' } } }));
  assert.deepEqual((await prepareWorktree(repo, await createTopicWorktree(repo, null, 'demo'))).linked, []);
});

test('the scratch folder is invisible to git and never blocks removal', async (t) => {
  const { repo } = setup(t);
  const dir = await createTopicWorktree(repo, null, 'demo');
  await prepareWorktree(repo, dir);
  write(path.join(dir, 'tmp/perf/profile.json'), 'x');
  assert.equal(status(dir), '');
  const result = await reclaimWorktree(repo, dir);
  assert.equal(result.removed, true);
  assert.equal(fs.existsSync(dir), false);
  assert.ok(fs.existsSync(path.join(repo, 'node_modules/dep/index.js')));
  assert.match(git(repo, 'branch', '--list', result.branch), /orbit\/topic-/); // the branch stays
  // A project that keeps its own files in tmp/ gets another folder.
  write(path.join(repo, 'tmp/keep.txt'), 'tracked');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'tmp');
  const other = await createTopicWorktree(repo, null, 'demo');
  assert.equal((await prepareWorktree(repo, other)).tmp, '.orbit-tmp');
  assert.equal(status(other), '');
});

test('only a worktree without unsaved work is removed', async (t) => {
  const { repo } = setup(t);
  const dir = await createTopicWorktree(repo, null, 'demo');
  const check = async () => { const r = await reclaimWorktree(repo, dir); assert.ok(fs.existsSync(dir) !== r.removed); return r; };
  write(path.join(dir, 'new.txt'), 'work');
  assert.match((await check()).reason, /uncommitted.*new\.txt/);
  fs.rmSync(path.join(dir, 'new.txt'));
  write(path.join(dir, 'data/db.sqlite'), 'rows');
  assert.deepEqual([(await check()).state], ['local']);
  // The same bytes in the main copy: nothing to lose.
  write(path.join(repo, 'data/db.sqlite'), 'rows');
  assert.equal((await inspectWorktree(repo, dir)).state, 'clean');
  write(path.join(repo, 'data/db.sqlite'), 'ROWS');
  assert.equal((await inspectWorktree(repo, dir)).state, 'local');
  // The owner can declare a project folder disposable.
  git(repo, 'config', '--add', 'orbit.scratch', 'data/');
  assert.equal((await inspectWorktree(repo, dir)).state, 'clean');
  git(dir, 'checkout', '-q', '--detach');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'orphan');
  assert.equal((await check()).state, 'detached');
  git(dir, 'checkout', '-qb', 'saved');
  assert.equal((await reclaimWorktree(repo, dir, { kept: () => true })).state, 'busy');
  assert.equal((await check()).removed, true);
});

test('a removed worktree comes back at the same path with its commits', async (t) => {
  const { repo } = setup(t);
  const dir = await createTopicWorktree(repo, null, 'demo');
  write(path.join(dir, 'result.txt'), 'done');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'result');
  const gone = await reclaimWorktree(repo, dir);
  // Two tasks of one session may ask at the same time.
  assert.deepEqual(await Promise.all([restoreWorktree(repo, dir, gone), restoreWorktree(repo, dir, gone)]), [dir, dir]);
  assert.equal(read(path.join(dir, 'result.txt')), 'done');
  assert.equal(worktreeList(repo).find((x) => x.dir === dir).branch, gone.branch);
  // The branch is open in the main copy meanwhile: the same commit is checked out without it.
  const again = await reclaimWorktree(repo, dir);
  git(repo, 'checkout', '-q', again.branch);
  await restoreWorktree(repo, dir, again);
  assert.equal(git(dir, 'rev-parse', 'HEAD'), again.head);
  assert.equal(worktreeList(repo).find((x) => x.dir === dir).branch, '(detached)');
});

test('a status check does not make an idle worktree look fresh', async (t) => {
  const { repo } = setup(t);
  const dir = await createTopicWorktree(repo, null, 'demo');
  const index = path.join(read(path.join(dir, '.git')).match(/^gitdir:\s*(.+)$/m)[1], 'index');
  const old = new Date(Date.now() - 48 * 3600e3);
  fs.utimesSync(path.join(dir, 'package.json'), new Date(), new Date()); // stale stat data: plain `git status` would rewrite the index
  fs.utimesSync(index, old, old);
  await inspectWorktree(repo, dir);
  assert.equal(Math.round(fs.statSync(index).mtimeMs / 1000), Math.round(old.getTime() / 1000));
  const { removed } = await sweepWorktrees(repo, { idleMs: 0, keep: (x) => x === dir });
  assert.deepEqual(removed, []);
});

test('little disk space: no new worktree from the bot, a restore or an agent', async (t) => {
  const { repo, home } = setup(t);
  const fake = (free) => ({ statfs: () => ({ bavail: free, blocks: 400, bsize: 1024 ** 3 }), dir: home });
  assert.equal(diskRoom({ ...fake(9), env: {} }).ok, false);
  assert.equal(diskRoom({ ...fake(11), env: {} }).ok, true);
  assert.equal(diskRoom({ ...fake(11), env: { ORBIT_DISK_MIN_FREE_GB: '20' } }).ok, false);
  assert.equal(diskRoom({ ...fake(0), env: { ORBIT_DISK_MIN_FREE_GB: '0' } }).ok, true);
  assert.equal(diskRoom({ statfs: () => ({ bavail: 3, blocks: 20, bsize: 1024 ** 3 }), dir: home, env: {} }).ok, true); // a small disk
  const dir = await createTopicWorktree(repo, null, 'demo');
  const gone = await reclaimWorktree(repo, dir);
  process.env.ORBIT_DISK_MIN_FREE_GB = '99999';
  t.after(() => { process.env.ORBIT_DISK_MIN_FREE_GB = '0'; });
  const low = (e) => e.code === 'DISK_LOW' && /Low disk space/.test(e.message);
  await assert.rejects(() => createTopicWorktree(repo, null, 'demo'), low);
  await assert.rejects(() => selectBranch(repo, null, 'demo', gone.branch), low);
  await assert.rejects(restoreWorktree(repo, dir, gone), low);
  assert.equal(worktreeList(repo).length, 1);
  const root = process.env.ORBIT_WORKTREES_DIR;
  assert.match(evaluate(`git worktree add ${root}/demo/x`, home, root).message, /Low disk space/);
  assert.equal(evaluate('git status', home, root).allow, true);
});

test('a project may leave folders out of new worktrees; restore does the same and the main copy keeps everything', async (t) => {
  const { repo } = setup(t);
  write(path.join(repo, 'art/big.bin'), 'x');
  write(path.join(repo, 'public/models/m.glb'), 'x');
  write(path.join(repo, 'public/index.html'), 'x');
  write(path.join(repo, 'art/tool/package.json'), '{}');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'assets');
  write(path.join(repo, '.orbit-project.json'), JSON.stringify({ worktree: { sparseExclude: ['art/', 'public/models', '../x', '/', '*', '-n', '.git'] } }));
  const dir = await createTopicWorktree(repo, null, 'demo');
  const has = (file) => fs.existsSync(path.join(dir, file));
  assert.deepEqual(['art', 'public/models/m.glb', 'public/index.html', 'package.json'].map(has), [false, false, true, true]);
  assert.equal(status(dir), '');
  assert.equal(status(repo), '?? .orbit-project.json');
  assert.ok(fs.existsSync(path.join(repo, 'art/big.bin')));
  const info = await prepareWorktree(repo, dir);
  assert.deepEqual([info.excluded, info.linked], [['art', 'public/models'], ['.']]);
  assert.match(worktreeBrief(info), /art, public\/models.*sparse-checkout add/);
  git(dir, 'sparse-checkout', 'add', '/art/');
  assert.equal(has('art/big.bin'), true);
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'work');
  const gone = await reclaimWorktree(repo, dir);
  assert.equal(gone.removed, true);
  await restoreWorktree(repo, dir, gone);
  assert.deepEqual([has('art'), has('public/index.html'), status(dir)], [false, true, '']);
  assert.equal(git(dir, 'rev-parse', 'HEAD'), gone.head);
});

test('a missing worktree without a record is found by its folder name', async (t) => {
  const { repo, home } = setup(t);
  const dir = await createTopicWorktree(repo, null, 'demo');
  const branch = git(dir, 'branch', '--show-current');
  assert.equal(reclaimedWorktree(repo, 'demo', dir), null); // still there
  await reclaimWorktree(repo, dir);
  assert.deepEqual(reclaimedWorktree(repo, 'demo', dir), { branch, head: null });
  git(repo, 'branch', '-qD', branch);
  assert.deepEqual(reclaimedWorktree(repo, 'demo', dir), { branch, head: null }); // merged topic branches are deleted
  assert.equal(reclaimedWorktree(repo, 'other', dir), null);
  assert.equal(reclaimedWorktree(repo, 'demo', path.join(home, 'elsewhere-abc123')), null);
});
