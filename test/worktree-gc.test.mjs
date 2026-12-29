import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawn } from 'node:child_process';
process.env.ORBIT_LANG = 'en';
process.env.ORBIT_DISK_MIN_FREE_GB = '0';
const { createTopicWorktree, diskRoom, selectBranch, worktreeList } = await import('../src/agents/git-workspaces.mjs');
const { expireArchives, inspectWorktree, noteReleased, heldUntil, prepareWorktree, reclaimWorktree, reclaimedWorktree, restoreWorktree, scratchNotice, sweepWorktrees, tidyWorktree, worktreeBrief } = await import('../src/agents/worktree-gc.mjs');
const { createAutonomy } = await import('../src/orchestra/autonomy.mjs');
const { readyBranch, releasedBranch } = await import('../src/orchestra/result-critic.mjs');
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
  assert.equal((await inspectWorktree(repo, dir)).state, 'local');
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
  const note = reclaimedWorktree(repo, 'demo', dir);
  assert.deepEqual([note.branch, note.head], [branch, git(repo, 'rev-parse', branch)]);
  fs.rmSync(path.join(home, 'wt/.released'), { recursive: true }); // removed before notes were kept
  assert.deepEqual(reclaimedWorktree(repo, 'demo', dir), { branch, head: null });
  git(repo, 'branch', '-qD', branch);
  assert.deepEqual(reclaimedWorktree(repo, 'demo', dir), { branch, head: null }); // merged topic branches are deleted
  assert.equal(reclaimedWorktree(repo, 'other', dir), null);
  assert.equal(reclaimedWorktree(repo, 'demo', path.join(home, 'elsewhere-abc123')), null);
});

test('small ignored data is archived with the removal and comes back with the folder, on the branch it had', async (t) => {
  const { repo } = setup(t);
  const topic = await createTopicWorktree(repo, null, 'demo'); // the folder is named after the topic branch
  git(topic, 'checkout', '-qb', 'swarm/work');
  git(topic, 'commit', '-q', '--allow-empty', '-m', 'work');
  const head = git(topic, 'rev-parse', 'HEAD');
  write(path.join(topic, 'data/db.sqlite'), 'rows');
  write(path.join(topic, 'data/logs/server.log'), 'log');
  const gone = await reclaimWorktree(repo, topic);
  assert.equal(gone.removed, true);
  assert.equal(fs.existsSync(topic), false);
  assert.equal(fs.statSync(gone.archive).mode & 0o777, 0o600);
  // No record in the bot's state: the note next to the worktrees answers, whoever removed the folder.
  const found = reclaimedWorktree(repo, 'demo', topic);
  assert.deepEqual([found.branch, found.head], ['swarm/work', head]);
  await restoreWorktree(repo, topic, found);
  assert.deepEqual([git(topic, 'branch', '--show-current'), git(topic, 'rev-parse', 'HEAD')], ['swarm/work', head]);
  assert.deepEqual([read(path.join(topic, 'data/db.sqlite')), read(path.join(topic, 'data/logs/server.log'))], ['rows', 'log']);
  assert.equal(fs.existsSync(gone.archive), false);
});

test('large data, open files and uncommitted work keep the folder', async (t) => {
  const { repo } = setup(t);
  const dir = await createTopicWorktree(repo, null, 'demo');
  write(path.join(dir, 'data/big.bin'), '');
  fs.truncateSync(path.join(dir, 'data/big.bin'), 65 * 1024 * 1024);
  assert.equal((await reclaimWorktree(repo, dir)).state, 'local');
  write(path.join(dir, 'data/big.bin'), 'small');
  // A process elsewhere holds the database open: the current folder alone would not show it.
  const holder = spawn('sleep', ['30'], { cwd: os.tmpdir(), stdio: ['ignore', fs.openSync(path.join(dir, 'data/big.bin'), 'a'), 'ignore'] });
  t.after(() => holder.kill('SIGKILL'));
  await new Promise((resolve) => holder.once('spawn', resolve));
  assert.equal((await reclaimWorktree(repo, dir)).state, 'busy');
  assert.deepEqual((await tidyWorktree(dir)).names, []);
  holder.kill('SIGKILL');
  await new Promise((resolve) => holder.once('exit', resolve));
  write(path.join(dir, 'draft.txt'), 'work');
  assert.equal((await reclaimWorktree(repo, dir)).state, 'dirty');
  assert.ok(fs.existsSync(path.join(dir, 'data/big.bin')));
});

test('short of space only old scratch and build output leave a living copy', async (t) => {
  const { repo } = setup(t, 'node_modules/\ndist/\ntmp/\n');
  write(path.join(repo, 'keep/tmp.txt'), 'x');
  const dir = await createTopicWorktree(repo, null, 'demo');
  await prepareWorktree(repo, dir);
  const old = new Date(Date.now() - 12 * 3600e3);
  write(path.join(dir, 'tmp/old/a'), 'x');
  write(path.join(dir, 'tmp/fresh'), 'x');
  write(path.join(dir, 'dist/app.js'), 'x');
  write(path.join(dir, 'draft.txt'), 'work');
  fs.utimesSync(path.join(dir, 'tmp/old/a'), old, old); // the newest file inside decides
  fs.utimesSync(path.join(dir, 'tmp/old'), old, old);
  assert.deepEqual((await tidyWorktree(dir, { kept: () => true })).names, []);
  assert.deepEqual((await tidyWorktree(dir, { deps: false, olderMs: 6 * 3600e3 })).names.sort(), ['dist', 'tmp']);
  assert.deepEqual(['tmp/old', 'tmp/fresh', 'dist/app.js', 'draft.txt'].map((f) => fs.existsSync(path.join(dir, f))), [false, true, false, true]);
});

test('a result waiting for review is still verified after its folder is released', async (t) => {
  const { repo } = setup(t);
  const dir = await createTopicWorktree(repo, null, 'demo');
  const baseline = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'result');
  const commit = git(dir, 'rev-parse', 'HEAD'), branch = git(dir, 'branch', '--show-current');
  assert.equal(await readyBranch(dir, baseline, commit), branch);
  await reclaimWorktree(repo, dir);
  assert.equal(await releasedBranch(repo, branch, baseline, commit), branch);
  git(repo, 'branch', '-qf', branch, baseline); // the branch moved: the card is stale
  assert.equal(await releasedBranch(repo, branch, baseline, commit), null);
});

test('archives with secrets are private, never printed and deleted after their term', async (t) => {
  const { repo, home } = setup(t);
  const dir = await createTopicWorktree(repo, null, 'demo');
  const secret = ['planted', 'value', 'for', 'this', 'test'].join('-'); // put together: nothing here looks like a key
  write(path.join(dir, '.env'), `KEY=${secret}`);
  write(path.join(dir, 'data/id_key'), secret);
  const released = path.join(home, 'wt/.released');
  fs.mkdirSync(released, { recursive: true });
  fs.chmodSync(released, 0o755); // a folder that was already there is closed too
  const printed = [];
  for (const name of ['log', 'error', 'warn']) t.mock.method(console, name, (...args) => printed.push(args.join(' ')));
  const gone = await reclaimWorktree(repo, dir);
  assert.equal(gone.removed, true);
  assert.equal(fs.statSync(released).mode & 0o777, 0o700);
  for (const name of fs.readdirSync(released)) {
    const file = path.join(released, name);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600, name);
    if (name.endsWith('.json')) assert.equal(read(file).includes(secret), false);
  }
  assert.equal(await expireArchives({ keepMs: 30 * 24 * 3600e3 }), 0);
  assert.equal(await expireArchives({ keepMs: 30 * 24 * 3600e3, now: Date.now() + 31 * 24 * 3600e3 }), 1);
  assert.equal(fs.existsSync(gone.archive), false);
  await restoreWorktree(repo, dir, reclaimedWorktree(repo, 'demo', dir)); // the folder still comes back
  assert.deepEqual([git(dir, 'rev-parse', 'HEAD'), fs.existsSync(path.join(dir, '.env'))], [gone.head, false]);
  assert.equal(JSON.stringify([printed, gone]).includes(secret), false);
});

test('a folder removed by hand: the ready result is accepted by branch and commit, the continuation gets that branch', async (t) => {
  const { repo, home } = setup(t);
  const dir = await createTopicWorktree(repo, null, 'demo');
  const branch = git(dir, 'branch', '--show-current');
  const baseline = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'result');
  const commit = git(dir, 'rev-parse', 'HEAD');
  git(repo, 'worktree', 'remove', dir); // no note, no record
  const item = { id: 'i1', project: 'demo', title: 'x', status: 'ready', run: { id: 'r1' }, result: { workspace: dir, baseline, branch, commit } };
  const s = { generation: 'g', autonomy: { items: [item], decisions: [] } };
  const autonomy = createAutonomy({ s, state: { jobs: {} }, now: Date.now, save() {}, visible: () => true, projects: () => ['demo'],
    sessions: () => [], agents: () => [], canRun: () => true, leaderIdle: () => true, repoDir: () => repo });
  await autonomy.reviewBatch([{ id: 'i1', runId: 'r1', project: 'demo', branch, commit }], true);
  assert.equal(s.autonomy.items[0].status, 'done');
  await restoreWorktree(repo, dir, reclaimedWorktree(repo, 'demo', dir));
  assert.deepEqual([git(dir, 'branch', '--show-current'), git(dir, 'rev-parse', 'HEAD')], [branch, commit]);

  // The session had switched to another branch: the name of the folder would lead to the wrong one, a note does not.
  git(dir, 'checkout', '-qb', 'swarm/story');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'story');
  const head = git(dir, 'rev-parse', 'HEAD');
  git(repo, 'worktree', 'remove', dir);
  assert.equal(reclaimedWorktree(repo, 'demo', dir).branch, branch);
  const list = path.join(home, 'HEADS.txt');
  write(list, `${path.basename(dir)} swarm/story ${head}\n`);
  const script = fileURLToPath(new URL('../scripts/worktree-note.mjs', import.meta.url));
  assert.match(execFileSync(process.execPath, [script, repo, path.dirname(dir), list], { encoding: 'utf8' }), /^recorded/);
  assert.equal(await noteReleased(repo, dir, { branch, head: commit }), false); // the first note stands
  await restoreWorktree(repo, dir, reclaimedWorktree(repo, 'demo', dir));
  assert.deepEqual([git(dir, 'branch', '--show-current'), git(dir, 'rev-parse', 'HEAD')], ['swarm/story', head]);
});

test('a finished copy with uncommitted code loses frames, builds and node_modules, and nothing git does not have', async (t) => {
  const { repo, modules } = setup(t, 'node_modules/\ndist/\ntmp/\ndata/\n.env\n');
  const dir = await createTopicWorktree(repo, null, 'demo');
  await prepareWorktree(repo, dir);
  write(path.join(dir, 'draft.txt'), 'work');
  write(path.join(dir, 'packages/a/index.js'), 'edited');
  write(path.join(dir, '.env'), 'KEY=1');
  write(path.join(dir, 'data/base.db'), 'rows');
  write(path.join(dir, 'dist/app.js'), 'built');
  write(path.join(dir, 'tmp/film/0001.png'), Buffer.alloc(300000, 1));
  write(path.join(dir, 'tmp/film/make.py'), 'script');
  write(path.join(dir, 'tmp/venv/lib/x.py'), 'package');
  write(path.join(dir, 'tmp/clone/.git/HEAD'), 'ref: refs/heads/x');
  write(path.join(dir, 'tmp/clone/big.bin'), 'x');
  assert.equal((await reclaimWorktree(repo, dir)).state, 'dirty');
  const long = new Date(Date.now() - 9 * 3600e3);
  fs.utimesSync(dir, long, long);
  const all = () => execFileSync('find', [dir, '-type', 'f'], { encoding: 'utf8' }).split('\n').sort().join('\n');
  const before = all(), list = await tidyWorktree(dir, { dry: true });
  assert.equal(all(), before); // the list touches nothing
  const done = await tidyWorktree(dir);
  assert.deepEqual([done.bytes, done.names], [list.bytes, list.names]);
  assert.ok(done.bytes >= 300000);
  const there = (f) => fs.existsSync(path.join(dir, f));
  assert.deepEqual(['draft.txt', '.env', 'data/base.db', 'tmp/film/make.py', 'tmp/clone/big.bin'].map(there), [true, true, true, true, true]);
  assert.deepEqual(['dist', 'node_modules', 'tmp/film/0001.png', 'tmp/venv'].map(there), [false, false, false, false]);
  assert.equal(read(path.join(dir, 'packages/a/index.js')), 'edited');
  assert.ok(fs.existsSync(path.join(modules, 'dep/index.js')));
  assert.equal(Math.round(fs.statSync(dir).mtimeMs), Math.round(long.getTime())); // cleaning does not make it look used
  assert.deepEqual((await prepareWorktree(repo, dir)).linked, ['.']); // and the next task gets its dependencies back
  assert.ok(there('node_modules/dep/index.js'));
});

test('a picture committed from the scratch folder neither keeps the copy forever nor is lost', async (t) => {
  const { repo } = setup(t, 'node_modules/\ntmp/\n');
  const dir = await createTopicWorktree(repo, null, 'demo');
  await prepareWorktree(repo, dir);
  write(path.join(dir, 'tmp/evidence/a.png'), 'proof');
  git(dir, 'add', '-f', 'tmp/evidence/a.png');
  git(dir, 'commit', '-qm', 'evidence');
  write(path.join(dir, 'tmp/frames/1.png'), 'raw');
  write(path.join(dir, 'tmp/one.png'), 'raw');
  write(path.join(dir, 'draft.txt'), 'work');
  await tidyWorktree(dir);
  assert.deepEqual(['tmp/evidence/a.png', 'tmp/frames', 'tmp/one.png'].map((f) => fs.existsSync(path.join(dir, f))), [true, false, false]);
  assert.equal(status(dir), '?? draft.txt');
  fs.rmSync(path.join(dir, 'draft.txt'));
  write(path.join(dir, 'tmp/frames/1.png'), 'raw');
  assert.equal((await inspectWorktree(repo, dir)).state, 'clean');
});

test('a task over its scratch budget is told once, again at twice the size', () => {
  const memo = {}, GB = 1024 ** 3, say = (gb) => Boolean(scratchNotice(gb * GB, 2 * GB, memo));
  assert.deepEqual([1, 2.5, 3, 4.9, 5.1, 1, 2.5].map(say), [false, true, false, false, true, false, true]);
  assert.equal(scratchNotice(null, 2 * GB, {}), null);
  assert.equal(scratchNotice(9 * GB, 0, {}), null);
});

test('a locked copy is neither removed nor tidied until its time', async (t) => {
  const { repo } = setup(t, 'node_modules/\ntmp/\n');
  const dir = await createTopicWorktree(repo, null, 'demo');
  await prepareWorktree(repo, dir);
  write(path.join(dir, 'tmp/frames/1.png'), 'raw');
  git(repo, 'worktree', 'lock', '--reason', `orbit-hold-until=${new Date(Date.now() + 3600e3).toISOString()} evening build`, dir);
  assert.equal((await reclaimWorktree(repo, dir)).state, 'held');
  assert.deepEqual((await tidyWorktree(dir)).names, []);
  assert.ok(fs.existsSync(path.join(dir, 'tmp/frames/1.png')));
  assert.equal(heldUntil(dir, Date.now() + 7200e3), null); // the time passed: the lock is dropped
  assert.equal((await reclaimWorktree(repo, dir)).removed, true);
});
