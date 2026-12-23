import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { critique, criticNote, readHead } from '../src/orchestra/result-critic.mjs';

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
const evidence = x => 'Summary\nORBIT_EVIDENCE ' + (typeof x === 'string' ? x : JSON.stringify(x));
function repo(t) {
  const parent = mkdtempSync(join(tmpdir(), 'orbit-critic-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const dir = join(parent, 'repo');
  mkdirSync(join(dir, 'app', 'src'), { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@example.invalid');
  git(dir, 'config', 'user.name', 'Test');
  writeFileSync(join(dir, 'README.md'), 'one');
  writeFileSync(join(dir, 'app', 'src', 'a.js'), 'a');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'Initial');
  return { parent, dir };
}

test('more than eight files, an abbreviated HEAD and a sent path are notes, not a mismatch', async t => {
  const { dir } = repo(t);
  const head = await readHead(dir);
  const files = ['README.md', 'app/src/a.js', ...Array.from({ length: 25 }, (_, i) => `docs/f${i}.md`)];
  for (const f of files.slice(2)) { mkdirSync(join(dir, 'docs'), { recursive: true }); writeFileSync(join(dir, f), 'x'); }
  const result = await critique({ answer: evidence({ files, commit: head.slice(0, 8), sent: ['out/report.pdf'] }), cwd: dir,
    receipts: [{ name: 'report.pdf', messageId: 7 }] });
  assert.equal(result.status, 'noted');
  assert.deepEqual(result.issues, []);
  assert.equal(result.commit, head);
  assert.equal(result.filesPresent, 20);
  assert.match(criticNote(result), /Evidence check: noted\..*Abbreviated commit id\..*7 more files were not checked/);
});

test('a commit made in another worktree of the same repo is a note with the branch name', async t => {
  const { parent, dir } = repo(t);
  const other = join(parent, 'feature');
  git(dir, 'worktree', 'add', '-q', '-b', 'feature/x', other);
  writeFileSync(join(other, 'new.txt'), 'n');
  git(other, 'add', '.');
  git(other, 'commit', '-q', '-m', 'Feature');
  const commit = await readHead(other);
  const result = await critique({ answer: evidence({ files: ['new.txt'], commit }), cwd: dir });
  assert.equal(result.status, 'noted');
  assert.equal(result.elsewhere, 'feature/x');
  assert.equal(result.commit, undefined, 'HEAD of the session folder is not claimed');
  // A backlog run must deliver its assigned worktree's HEAD: the same claim is a mismatch there.
  const strict = await critique({ answer: evidence({ commit }), cwd: dir, baseline: await readHead(dir) });
  assert.equal(strict.status, 'mismatch');
});

test('paths relative to the repo root from a sub-folder session are found', async t => {
  const { dir } = repo(t);
  const result = await critique({ answer: evidence({ files: ['README.md', 'app/src/a.js'] }), cwd: join(dir, 'app') });
  assert.equal(result.status, 'noted');
  assert.equal(result.filesPresent, 2);
});

test('false claims stay a mismatch: unknown commit, nothing exists, no receipt, broken JSON', async t => {
  const { dir } = repo(t);
  assert.equal((await critique({ answer: evidence({ commit: 'b'.repeat(40) }), cwd: dir })).status, 'mismatch');
  assert.equal((await critique({ answer: evidence({ commit: 'deadbeef1' }), cwd: dir })).status, 'mismatch');
  assert.equal((await critique({ answer: evidence({ files: ['nope.txt', 'gone/also.txt'] }), cwd: dir })).status, 'mismatch');
  assert.equal((await critique({ answer: evidence({ sent: ['photo.png'] }), cwd: dir, receipts: [{ name: 'other.png', messageId: 3 }] })).status, 'mismatch');
  assert.equal((await critique({ answer: evidence('{"files":['), cwd: dir })).status, 'mismatch');
  assert.equal((await critique({ answer: evidence({ commit: 'not-a-hash' }), cwd: dir })).status, 'mismatch');
  assert.equal((await critique({ answer: evidence({ files: ['../outside.txt'] }), cwd: dir })).status, 'mismatch');
});

test('one missing file among present ones, extra fields and repeated lines are notes', async t => {
  const { dir } = repo(t);
  const head = await readHead(dir);
  const answer = 'Draft\nORBIT_EVIDENCE {"files":["x"]}\nFinal\nORBIT_EVIDENCE ' + JSON.stringify({ files: ['README.md', 'missing.md'], commit: head, branch: 'main' });
  const result = await critique({ answer, cwd: dir });
  assert.equal(result.status, 'noted');
  assert.equal(result.notes.length, 3);
});

test('a file deleted by the claimed commit counts as present', async t => {
  const { dir } = repo(t);
  git(dir, 'rm', '-q', 'README.md');
  git(dir, 'commit', '-q', '-m', 'Remove');
  const head = await readHead(dir);
  const result = await critique({ answer: evidence({ files: ['README.md'], commit: head }), cwd: dir });
  assert.equal(result.status, 'noted');
  assert.equal(result.filesPresent, 1);
});

test('a clean exact claim is still plainly verified', async t => {
  const { dir } = repo(t);
  const head = await readHead(dir);
  const result = await critique({ answer: evidence({ files: ['README.md'], commit: head }), cwd: dir });
  assert.equal(result.status, 'verified');
  assert.deepEqual(result.notes, []);
});
