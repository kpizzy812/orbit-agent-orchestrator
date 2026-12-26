import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { mentioned, namedBase, startPoint } from '../src/agents/task-bases.mjs';

const g = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
function repo(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-tb-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const base = path.join(dir, 'repo');
  fs.mkdirSync(base);
  g(base, 'init', '-q', '-b', 'main');
  g(base, 'config', 'user.name', 'Dev'); g(base, 'config', 'user.email', 'dev@example.com');
  const commit = message => { g(base, 'commit', '-q', '--allow-empty', '-m', message); return g(base, 'rev-parse', 'HEAD'); };
  const first = commit('first');
  g(base, 'switch', '-qc', 'swarm/lab'); const lab = commit('lab');
  g(base, 'switch', '-qc', 'swarm/busy', 'main'); const busy = commit('busy'); // what the main folder has open
  return { dir, base, commit, first, lab, busy };
}
const withOrigin = (base, sha) => { g(base, 'update-ref', 'refs/remotes/origin/main', sha); g(base, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'); };

test('the base a task names', async t => {
  const r = repo(t);
  const of = async text => (await namedBase(r.base, text)).commit;
  assert.equal(await of('Branch: feature/new from swarm/lab.'), r.lab);
  assert.equal(await of(`Start from swarm/lab ${r.first.slice(0, 8)}, please`), r.first, 'the commit is the exact base');
  assert.equal(await of('not from swarm/busy, but from swarm/lab'), r.lab);
  assert.equal(await of('Compare the report from yesterday. Branch: x from `swarm/lab`'), r.lab);
  assert.equal(await of('the numbers from yesterday'), null);
  assert.deepEqual(await namedBase(r.base, 'Branch: x from swarm/absent'), { commit: null, label: null, missing: ['swarm/absent'] });
  assert.deepEqual((await namedBase(r.base, 'from 0123abcd')).missing, ['0123abcd']);
});

test('the base in Russian wording', async t => {
  const r = repo(t), before = process.env.ORBIT_LANG;
  process.env.ORBIT_LANG = 'ru';
  t.after(() => { if (before === undefined) delete process.env.ORBIT_LANG; else process.env.ORBIT_LANG = before; });
  // "Branch: x from swarm/lab <sha>", "not from swarm/busy but from swarm/lab", "continue in the current branch"
  assert.equal((await namedBase(r.base, `\u0412\u0435\u0442\u043a\u0430: orbit/x \u043e\u0442 swarm/lab ${r.lab.slice(0, 8)}`)).commit, r.lab);
  assert.equal((await namedBase(r.base, '\u043d\u0435 \u043e\u0442 swarm/busy, \u0430 \u043e\u0442 swarm/lab')).commit, r.lab);
  assert.equal((await startPoint(r.base, { text: '\u041f\u0440\u043e\u0434\u043e\u043b\u0436\u0438 \u0432 \u0442\u0435\u043a\u0443\u0449\u0435\u0439 \u0432\u0435\u0442\u043a\u0435' })).commit, r.busy);
});

test('a new copy starts from the default branch, not from what happens to be open', async t => {
  const r = repo(t);
  const start = async options => (await startPoint(r.base, options)).commit;
  assert.equal(await start(), r.first, 'without origin: main');
  assert.equal(await start({ text: 'work in the current branch' }), r.busy);
  assert.equal(await start({ opened: true }), r.busy);
  assert.equal(await start({ opened: true, text: 'from swarm/lab' }), r.lab);
  withOrigin(r.base, r.first);
  g(r.base, 'switch', '-q', 'main'); const unpushed = r.commit('unpushed');
  assert.equal(await start(), unpushed, 'local main holds all of origin and more');
  assert.equal(await start({ text: 'from main' }), unpushed);
  withOrigin(r.base, r.lab); // diverged: origin wins
  assert.equal(await start(), r.lab);
  assert.equal(await start({ text: 'from main' }), r.lab);
  g(r.base, 'switch', '-q', 'swarm/busy'); g(r.base, 'branch', '-qD', 'main');
  assert.equal(await start(), r.lab, 'no local main');
});

test('without origin and without main the copy starts from HEAD', async t => {
  const r = repo(t);
  g(r.base, 'branch', '-qD', 'main');
  assert.equal((await startPoint(r.base)).commit, r.busy);
});

test('what a text mentions: branches, tags, remote branches and commits that exist', async t => {
  const r = repo(t);
  g(r.base, 'tag', '-a', '-m', 'v', 'release-1.0', r.first);
  g(r.base, 'update-ref', 'refs/remotes/origin/only/there', r.first);
  const found = await mentioned(r.base, `Take swarm/lab, release-1.0 and only/there; see ${r.busy.slice(0, 9)}. Session 758cd0ae, branch new/one.`);
  assert.deepEqual(found.refs, [{ name: 'swarm/lab', sha: r.lab }, { name: 'release-1.0', sha: r.first }, { name: 'only/there', sha: r.first },
    { name: `commit-${r.busy.slice(0, 12)}`, sha: r.busy }]);
  assert.deepEqual(found.missing, []);
  assert.deepEqual(await mentioned(r.base, ''), { refs: [], missing: [], held: [], blocked: false });
});

test('pasted text takes nothing to a host that is not committed history, and no secret files', async t => {
  const r = repo(t);
  g(r.base, 'switch', '-q', 'main');
  const put = (file, body = 'x') => { fs.mkdirSync(path.dirname(path.join(r.base, file)), { recursive: true }); fs.writeFileSync(path.join(r.base, file), body); g(r.base, 'add', '-f', file); };
  put('tracked.txt'); g(r.base, 'commit', '-qm', 'tracked');
  fs.writeFileSync(path.join(r.base, 'tracked.txt'), 'uncommitted'); fs.writeFileSync(path.join(r.base, '.env'), 'KEY=1');
  g(r.base, 'stash', 'push', '-u', '-q');
  const stash = g(r.base, 'rev-parse', 'stash'), untracked = g(r.base, 'rev-parse', 'stash^3');
  const hidden = g(r.base, 'commit-tree', 'main^{tree}', '-p', 'main', '-m', 'snapshot of another session');
  g(r.base, 'update-ref', 'refs/orbit/sync/other', hidden);
  const dangling = g(r.base, 'commit-tree', 'main^{tree}', '-p', 'main', '-m', 'dangling');
  const text = `stash ${stash} ${untracked.slice(0, 12)}, refs/orbit/sync/other, ${hidden.slice(0, 10)}, from ${dangling.slice(0, 10)}`;
  const found = await mentioned(r.base, text);
  assert.deepEqual(found.refs, []);
  assert.equal(found.held.length, 4);
  // A branch whose own history adds a secret file, even one removed later, is not sent; templates and source files are.
  g(r.base, 'switch', '-qc', 'leaky'); put('conf/.env', 'KEY=1'); g(r.base, 'commit', '-qm', 'oops'); g(r.base, 'rm', '-q', 'conf/.env'); g(r.base, 'commit', '-qm', 'removed');
  g(r.base, 'switch', '-qc', 'fine', 'main'); put('.env.example'); put('src/credentials.ts'); g(r.base, 'commit', '-qm', 'templates');
  g(r.base, 'switch', '-q', 'main');
  const branches = await mentioned(r.base, 'Branch: x from leaky; also fine');
  assert.deepEqual(branches.refs.map(x => x.name), ['fine']);
  assert.deepEqual(branches.held.map(x => [x.name, x.why]), [['leaky', 'secrets']]);
  assert.equal(branches.blocked, true, 'the base of the task itself is held');
  assert.equal((await mentioned(r.base, 'look at leaky')).blocked, false);
});

test('a topic worktree: the named base, the default branch, or the branch of the copy it continues', async t => {
  const r = repo(t);
  process.env.ORBIT_WORKTREES_DIR = path.join(r.dir, 'trees');
  const { createTopicWorktree, worktreesRoot } = await import('../src/agents/git-workspaces.mjs');
  assert.ok(worktreesRoot().startsWith(r.dir));
  const head = async (source, text) => g(await createTopicWorktree(source, null, 'demo', { text }), 'rev-parse', 'HEAD');
  assert.equal(await head(r.base), r.first);
  assert.equal(await head(r.base, 'from swarm/lab'), r.lab);
  const opened = path.join(r.dir, 'opened');
  g(r.base, 'worktree', 'add', '-q', opened, 'swarm/lab');
  assert.equal(await head(opened), r.lab);
});
