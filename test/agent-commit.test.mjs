import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { commitTarget, commitWork } from '../src/agents/agent-commit.mjs';

function fixture(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ac-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const raw = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'user.name=T', '-c', 'user.email=t@example.invalid', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const repo = path.join(home, 'repo'), own = path.join(home, 'own'), other = path.join(home, 'other');
  const write = (dir, name, text = `${name}\n`) => { const file = path.join(dir, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); return file; };
  fs.mkdirSync(repo);
  raw(repo, 'init', '-q', '-b', 'main');
  raw(repo, 'config', 'user.name', 'Owner'); raw(repo, 'config', 'user.email', 'owner@example.invalid');
  write(repo, 'a.txt'); write(repo, 'b.txt'); write(repo, 'src/c.txt'); write(repo, '.gitignore', 'ignored/\n');
  raw(repo, 'add', '-A'); raw(repo, 'commit', '-qm', 'init');
  raw(repo, 'worktree', 'add', '-q', '-b', 'orbit/topic-1', own);
  raw(repo, 'worktree', 'add', '-q', '-b', 'orbit/topic-2', other);
  const log = path.join(home, 'ran');
  const mark = name => { const file = path.join(home, `${name}.sh`); fs.writeFileSync(file, `#!/bin/sh\necho ${name} >> ${log}\n`, { mode: 0o755 }); return file; };
  const target = commitTarget(repo, own);
  const commit = (files, extra = {}, options) => commitWork(target, { message: 'Work', files, ...extra }, options);
  const refs = () => raw(repo, 'for-each-ref', '--format=%(refname) %(objectname)');
  return { home, repo, own, other, raw, write, mark, log, target, commit, refs, gitDir: path.join(repo, '.git/worktrees/own') };
}
const refuses = async (f, files, pattern, extra, options) => {
  const before = f.refs();
  await assert.rejects(f.commit(files, extra, options), pattern);
  assert.equal(f.refs(), before);
  assert.deepEqual(fs.readdirSync(f.gitDir).filter(name => /^orbit-|\.lock$/.test(name)), []);
};

test('the listed files become one commit on the own branch and the copy is clean afterwards', async (t) => {
  const f = fixture(t);
  f.write(f.own, 'a.txt', 'changed\n'); f.write(f.own, 'new/d.txt'); f.write(f.own, ':(glob)*'); fs.rmSync(path.join(f.own, 'b.txt'));
  fs.chmodSync(f.write(f.own, 'run.sh'), 0o755);
  const before = f.raw(f.own, 'rev-parse', 'HEAD'), main = f.raw(f.repo, 'rev-parse', 'main');
  const result = await f.commit(['a.txt', path.join(f.own, 'new/d.txt'), 'b.txt', './run.sh', ':(glob)*'], { message: 'Add d\n\nWhy: a test' });
  assert.equal(result.branch, 'orbit/topic-1');
  assert.equal(f.raw(f.own, 'rev-parse', 'HEAD'), result.commit);
  assert.equal(f.raw(f.own, 'rev-parse', 'HEAD^'), before);
  assert.equal(f.raw(f.repo, 'rev-parse', 'main'), main);
  assert.equal(f.raw(f.own, 'status', '--porcelain'), '');
  assert.equal(f.raw(f.own, 'show', '--format=%an %ae|%B', '--name-status', 'HEAD').replace(/\n+/g, '\n'), 'Owner owner@example.invalid|Add d\nWhy: a test\nA\t:(glob)*\nM\ta.txt\nD\tb.txt\nA\tnew/d.txt\nA\trun.sh');
  assert.match(f.raw(f.own, 'ls-tree', 'HEAD', 'run.sh'), /^100755/);
  f.raw(f.repo, 'fsck', '--strict');
});

test('what was not listed stays out, also when it is staged', async (t) => {
  const f = fixture(t);
  f.write(f.own, 'a.txt', '2\n'); f.write(f.own, 'b.txt', '2\n'); f.write(f.own, 'free.txt');
  f.raw(f.own, 'add', 'b.txt');
  await f.commit(['a.txt']);
  assert.equal(f.raw(f.own, 'show', '--format=', '--name-only', 'HEAD'), 'a.txt');
  assert.equal(f.raw(f.own, 'status', '--porcelain'), 'M  b.txt\n?? free.txt');
});

test('only an own worktree on a side branch is a target', async (t) => {
  const f = fixture(t);
  assert.equal(commitTarget(f.repo, f.repo), null);
  assert.equal(commitTarget(f.repo, path.join(f.own, 'src')), null);
  const alias = path.join(f.home, 'alias'); fs.symlinkSync(f.own, alias);
  assert.equal(commitTarget(f.repo, alias), null);
  await assert.rejects(commitWork(null, { message: 'x', files: ['a.txt'] }), /only to a task in a working copy/);
  f.write(f.repo, 'a.txt', 'shared\n');
  await assert.rejects(commitWork({ base: f.repo, cwd: f.repo, branch: 'main' }, { message: 'x', files: ['a.txt'] }), /shared project folder/);

  f.raw(f.repo, 'checkout', '-q', '--detach');
  f.raw(f.own, 'checkout', '-q', 'main');
  f.write(f.own, 'a.txt', 'to main\n');
  assert.equal(commitTarget(f.repo, f.own), null);
  await refuses(f, ['a.txt'], /another one is checked out/);
  await assert.rejects(commitWork({ ...f.target, branch: 'main' }, { message: 'x', files: ['a.txt'] }), /main branch/);
  // A main branch with another name is known from the remote.
  f.raw(f.own, 'checkout', '-q', '-b', 'develop');
  f.raw(f.repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/develop');
  await assert.rejects(commitWork({ ...f.target, branch: 'develop' }, { message: 'x', files: ['a.txt'] }), /main branch/);
});

test('a path cannot leave the copy: other folders, links, git files, nested repositories', async (t) => {
  const f = fixture(t);
  const foreign = f.write(f.other, 'x.txt');
  f.write(f.home, 'outside/secret.txt');
  for (const file of [foreign, '../other/x.txt', '/etc/passwd', '..', '.']) await refuses(f, [file], /Outside the working folder/);
  fs.symlinkSync(path.join(f.home, 'outside'), path.join(f.own, 'linked'));
  fs.symlinkSync(foreign, path.join(f.own, 'link.txt'));
  await refuses(f, ['linked/secret.txt'], /through a symbolic link/);
  await refuses(f, ['link.txt'], /Symbolic links are not committed/);
  await refuses(f, ['a.txt', '.git/config'], /Git's own files/);
  await refuses(f, ['.GIT/hooks/pre-commit'], /Git's own files/);
  f.write(f.own, 'vendor/lib/.git', 'gitdir: /nowhere\n'); f.write(f.own, 'vendor/lib/l.txt');
  await refuses(f, ['vendor/lib/l.txt'], /another repository/);
  await refuses(f, ['src'], /not folders/);
  await refuses(f, ['missing.txt'], /No such file/);
  f.write(f.own, 'ignored/i.txt');
  await refuses(f, ['ignored/i.txt'], /gitignore/);
});

test('a rewritten .git file does not redirect the commit to another copy or repository', async (t) => {
  const f = fixture(t);
  f.write(f.own, 'a.txt', '2\n');
  const evil = path.join(f.home, 'evil');
  fs.cpSync(path.join(f.repo, '.git'), evil, { recursive: true });
  for (const dir of [path.join(f.repo, '.git/worktrees/other'), path.join(f.repo, '.git'), evil, path.join(evil, 'worktrees/own')]) {
    fs.writeFileSync(path.join(f.own, '.git'), `gitdir: ${dir}\n`);
    await refuses(f, ['a.txt'], /not a worktree of this project/);
  }
});

test('planted hooks, filters and programs of the repository config do not run', async (t) => {
  const f = fixture(t);
  for (const hook of ['pre-commit', 'commit-msg', 'post-commit', 'prepare-commit-msg', 'reference-transaction', 'post-index-change']) fs.copyFileSync(f.mark(hook), path.join(f.repo, '.git/hooks', hook));
  const hooks = path.join(f.home, 'hooks'); fs.mkdirSync(hooks); fs.copyFileSync(f.mark('own-path'), path.join(hooks, 'reference-transaction'));
  for (const [key, value] of [['core.hooksPath', hooks], ['core.fsmonitor', f.mark('fsmonitor')], ['filter.x.clean', f.mark('clean')], ['filter.x.process', f.mark('process')],
    ['commit.gpgSign', 'true'], ['gpg.program', f.mark('gpg')], ['core.editor', f.mark('editor')], ['core.worktree', f.other], ['hook.y.command', f.mark('confhook')], ['hook.y.event', 'reference-transaction']]) execFileSync('git', ['config', '--file', path.join(f.repo, '.git/config'), key, value]);
  f.write(f.own, 'a.txt', '2\n');
  const result = await f.commit(['a.txt']);
  assert.deepEqual(result.hooksNotRun, ['pre-commit', 'commit-msg']);
  assert.equal(execFileSync('git', ['-C', f.repo, '--git-dir=.git', '-c', 'core.worktree=', 'show', 'orbit/topic-1:a.txt'], { encoding: 'utf8' }), '2\n');
  f.write(f.own, '.gitattributes', '*.bin filter=x\n'); f.write(f.own, 'big.bin');
  await assert.rejects(f.commit(['big.bin']), /git filter "x"/);
  assert.equal(fs.existsSync(f.log), false, fs.existsSync(f.log) ? fs.readFileSync(f.log, 'utf8') : '');
});

test('the request has room for a message and files only: no remote, branch, amend or option', async (t) => {
  const f = fixture(t);
  f.write(f.own, 'a.txt', '2\n');
  for (const extra of [{ push: true }, { remote: 'origin' }, { branch: 'main' }, { amend: true }, { args: ['--force'] }]) await refuses(f, ['a.txt'], /Only message and files/, extra);
  for (const files of [[], 'a.txt', [7], Array(1001).fill('a.txt')]) await refuses(f, files, /files|path inside/);
  await refuses(f, ['a.txt'], /message/, { message: ' ' });
  await refuses(f, ['--all'], /No such file/);
});

test('secrets stay out; what the last commit already holds does not block', async (t) => {
  const f = fixture(t);
  const token = `ghp_${'a1B2'.repeat(9)}`, key = ['-----BEGIN', 'PRIVATE KEY-----\nabc\n-----END', 'PRIVATE KEY-----'].join(' ');
  f.write(f.own, '.env', 'A=1\n'); await refuses(f, ['.env'], /file with secrets/);
  f.write(f.own, 'id.pem', 'x\n'); await refuses(f, ['id.pem'], /file with secrets/);
  f.write(f.own, 'a.txt', `${token}\n`); await refuses(f, ['a.txt'], /token or a private key/);
  f.write(f.own, 'a.txt', `${key}\n`); await refuses(f, ['a.txt'], /token or a private key/);
  f.write(f.own, 'a.txt', 'the plain value\n');
  await refuses(f, ['a.txt'], /secret of this server/, {}, { hasSecret: text => text.includes('plain value') });
  await refuses(f, ['a.txt'], /message looks like/, { message: `use ${token}` });
  f.write(f.own, 'a.txt', `${token}\n`); f.raw(f.own, 'commit', '-qam', 'fake token');
  f.write(f.own, 'a.txt', `${token}\nmore\n`); f.write(f.own, '.env.example', 'A=\n');
  assert.equal((await f.commit(['a.txt', '.env.example'])).files, 2);
});

test('an ended task, an unfinished merge, a busy index and an unchanged file make no commit', async (t) => {
  const f = fixture(t);
  await refuses(f, ['a.txt'], /Nothing to commit/);
  f.write(f.own, 'a.txt', '2\n');
  await refuses(f, ['a.txt'], /task has ended/, {}, { active: () => false });
  const merge = path.join(f.gitDir, 'MERGE_HEAD'); fs.writeFileSync(merge, 'x'); await refuses(f, ['a.txt'], /unfinished/); fs.rmSync(merge);
  const lock = path.join(f.gitDir, 'index.lock'); fs.writeFileSync(lock, 'theirs');
  await assert.rejects(f.commit(['a.txt']), /Another git command/);
  assert.equal(fs.readFileSync(lock, 'utf8'), 'theirs'); fs.rmSync(lock);
  const results = await Promise.allSettled([f.commit(['a.txt']), f.commit(['a.txt'])]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(f.raw(f.own, 'rev-list', '--count', 'main..HEAD'), '1');
});

test('a file left out of a sparse copy is not taken for a deleted one', async (t) => {
  const f = fixture(t);
  f.raw(f.own, 'sparse-checkout', 'set', '--no-cone', '/*', '!/src');
  await refuses(f, ['src/c.txt'], /Left out of this working copy/);
  f.write(f.own, 'a.txt', '2\n');
  await f.commit(['a.txt']);
  assert.equal(f.raw(f.own, 'ls-tree', '-r', '--name-only', 'HEAD'), '.gitignore\na.txt\nb.txt\nsrc/c.txt');
  assert.equal(f.raw(f.own, 'status', '--porcelain'), '');
});
