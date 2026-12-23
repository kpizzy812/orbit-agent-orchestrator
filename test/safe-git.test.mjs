import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { git, gitSync, repoOverrides, strictRepoConfig } from '../src/agents/safe-git.mjs';
import { createTopicWorktree, removeTopicWorktree } from '../src/agents/git-workspaces.mjs';
import { gitSnapshot } from '../src/orchestra/project-card.mjs';

// A repository whose config an agent has rewritten: every key below names a command that leaves a mark when it runs.
function planted(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'safe-git-')));
  process.env.AGY_WORKTREES_DIR = path.join(home, 'wt');
  t.after(() => { delete process.env.AGY_WORKTREES_DIR; strictRepoConfig(false); fs.rmSync(home, { recursive: true, force: true }); });
  const repo = path.join(home, 'repo'), log = path.join(home, 'ran');
  const raw = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'user.name=T', '-c', 'user.email=t@example.invalid', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  fs.mkdirSync(repo);
  raw(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'a.txt'), '1\n');
  raw(repo, 'add', '-A'); raw(repo, 'commit', '-qm', 'init');
  const mark = name => { const file = path.join(home, `${name}.sh`); fs.writeFileSync(file, `#!/bin/sh\necho ${name} >> ${log}\n`, { mode: 0o755 }); return file; };
  const ran = () => { try { return [...new Set(fs.readFileSync(log, 'utf8').trim().split('\n'))]; } catch { return []; } };
  return { home, repo, raw, mark, ran, clear: () => fs.rmSync(log, { force: true }) };
}

test('commands planted in a repository config never run in the bot\'s own git calls', async (t) => {
  const { repo, raw, mark, ran, clear } = planted(t);
  raw(repo, 'config', 'core.fsmonitor', mark('fsmonitor'));
  raw(repo, 'config', 'diff.external', mark('external'));
  raw(repo, 'config', 'diff.x.textconv', mark('textconv'));
  fs.copyFileSync(mark('hook'), path.join(repo, '.git/hooks/post-checkout'));
  fs.writeFileSync(path.join(repo, '.gitattributes'), '* diff=x\n');
  fs.writeFileSync(path.join(repo, 'a.txt'), '2\n');
  // The trap works with plain git, so the checks below prove something.
  execFileSync('git', ['-C', repo, 'status', '-sb'], { stdio: 'ignore' });
  assert.deepEqual(ran(), ['fsmonitor']);
  clear();

  assert.match(await git(repo, ['status', '-sb']), /M a\.txt/);
  assert.match(await git(repo, ['diff', 'HEAD']), /\+2/);
  assert.match(gitSync(repo, ['diff', '--stat']), /a\.txt/);
  assert.equal((await gitSnapshot(repo)).branch, 'main');
  const dir = await createTopicWorktree(repo, null, 'demo');
  assert.equal(removeTopicWorktree(repo, dir), null);
  assert.deepEqual(ran(), []);
});

test('a planted submodule config does not run, and a checked-out submodule keeps its worktree', async (t) => {
  const { home, repo, raw, mark, ran, clear } = planted(t);
  const lib = path.join(home, 'lib');
  fs.mkdirSync(lib);
  raw(lib, 'init', '-q', '-b', 'main'); fs.writeFileSync(path.join(lib, 'l.txt'), '1\n'); raw(lib, 'add', '-A'); raw(lib, 'commit', '-qm', 'lib');
  raw(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'lib'); raw(repo, 'commit', '-qm', 'sub');
  const dir = await createTopicWorktree(repo, null, 'demo');
  raw(dir, '-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', '-q');
  raw(path.join(dir, 'lib'), 'config', 'core.fsmonitor', mark('submodule'));
  clear();
  await git(dir, ['status', '-sb']); await git(dir, ['diff', 'HEAD']);
  assert.match(removeTopicWorktree(repo, dir), /submodule: lib/);
  assert.equal(fs.existsSync(dir), true);
  assert.deepEqual(ran(), []);
});

test('strict mode (sandboxed agent) also ignores repository filters and transport commands, not the owner\'s own', async (t) => {
  const { repo, raw, mark, ran, clear } = planted(t);
  raw(repo, 'config', 'filter.x.clean', mark('clean')); raw(repo, 'config', 'filter.x.smudge', mark('smudge'));
  raw(repo, 'config', 'core.sshCommand', mark('ssh')); raw(repo, 'remote', 'add', 'origin', 'ssh://127.0.0.1:1/x.git');
  fs.writeFileSync(path.join(repo, '.gitattributes'), '* filter=x\n'); raw(repo, 'add', '.gitattributes'); raw(repo, 'commit', '-qm', 'attrs');
  fs.writeFileSync(path.join(repo, 'a.txt'), '2\n');
  clear();
  strictRepoConfig(true);
  await git(repo, ['diff', '--stat']);
  removeTopicWorktree(repo, await createTopicWorktree(repo, null, 'demo'));
  await assert.rejects(git(repo, ['fetch', 'origin', 'main'], { timeout: 10000 }));
  assert.deepEqual(ran(), []);
  strictRepoConfig(false); // ordinary installs keep git-crypt, git-lfs and deploy keys working
  assert.throws(() => gitSync(repo, ['fetch', 'origin', 'main'], { timeout: 10000 }));
  assert.deepEqual(ran(), ['ssh']);

  assert.deepEqual(repoOverrides(['global', 'filter.lfs.clean\ngit-lfs clean', 'local', 'filter.lfs.clean\nevil', 'local', 'core.sshcommand\nevil', ''].join('\0')),
    ['-c', 'filter.lfs.clean=', '-c', 'filter.lfs.clean=git-lfs clean', '-c', 'core.sshcommand=ssh']);
});
