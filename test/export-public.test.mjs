import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { publicRepo, applyPublicName } from '../scripts/public-repo.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
// The export reads the private docs/public overlay, which the public repository does not contain.
const skip = existsSync(join(root, 'docs/public/README.md')) ? false : 'private overlay not present (public repo)';
const run = (out, env = {}) => execFileSync(process.execPath, [join(root, 'scripts/export-public.mjs'), out, '--git'],
  { env: { ...process.env, ...env }, stdio: 'pipe' }).toString();

test('export builds a ready repo with one commit, no remote, and the public name applied', { skip }, (t) => {
  const base = mkdtempSync(join(tmpdir(), 'orbit-export-')); t.after(() => rmSync(base, { recursive: true, force: true }));
  const out = join(base, 'o');
  run(out, { PUBLIC_REPO_OWNER: 'example-owner' });
  const git = (...a) => execFileSync('git', a, { cwd: out }).toString().trim();
  assert.equal(git('rev-list', '--count', 'HEAD'), '1');
  assert.equal(git('remote'), '');
  assert.equal(git('log', '-1', '--format=%an <%ae>'), 'Orbit <noreply@users.noreply.github.com>');
  assert.equal(git('status', '--porcelain'), '');
  const pkg = JSON.parse(readFileSync(join(out, 'package.json'), 'utf8'));
  assert.equal(pkg.name, 'orbit-agent-orchestrator');
  assert.equal(pkg.repository.url, 'git+https://github.com/example-owner/orbit-agent-orchestrator.git');
  assert.equal(pkg.homepage, 'https://github.com/example-owner/orbit-agent-orchestrator#readme');
  const readme = readFileSync(join(out, 'README.md'), 'utf8');
  assert.match(readme, /^# ORBIT — Agent Orchestrator/);
  assert.match(readme, /git clone https:\/\/github\.com\/example-owner\/orbit-agent-orchestrator orbit-agent-orchestrator/);
  let hits = [];
  try { hits = git('grep', '-lI', '-E', 'vps-agent-bot|\\{\\{REPO_', '--', '.', ':!scripts/export-public.mjs', ':!scripts/public-repo.mjs', ':!test/export-public.test.mjs').split('\n'); }
  catch (e) { if (e.status !== 1) throw e; }   // git grep exits 1 when nothing matches
  assert.deepEqual(hits, []);
  assert.ok(!existsSync(join(out, 'docs/memory.md')));
});

test('the name changes in one place: env override reaches package.json and README; no owner means no invented URL', { skip }, (t) => {
  const base = mkdtempSync(join(tmpdir(), 'orbit-export-')); t.after(() => rmSync(base, { recursive: true, force: true }));
  const out = join(base, 'o');
  run(out, { PUBLIC_REPO_NAME: 'renamed-repo', PUBLIC_REPO_OWNER: '' });
  const pkg = JSON.parse(readFileSync(join(out, 'package.json'), 'utf8'));
  assert.equal(pkg.name, 'renamed-repo');
  assert.equal(pkg.repository, undefined); assert.equal(pkg.homepage, undefined);
  assert.equal(pkg.private, true);
  assert.match(readFileSync(join(out, 'README.md'), 'utf8'), /git clone <url of renamed-repo> renamed-repo/);
});

test('bad names and owners are rejected', () => {
  assert.throws(() => publicRepo(root, { PUBLIC_REPO_NAME: 'a b;rm' }), /Invalid public repo name/);
  assert.throws(() => publicRepo(root, { PUBLIC_REPO_OWNER: 'x/y' }), /Invalid public repo owner/);
  assert.equal(applyPublicName.text('orbit-agent-orchestrator', { name: 'n', title: 't', url: '' }), 'n');
});

// Fixture "private" repo: a copy of the export tooling plus a few files, so upstream states can be varied.
function fixture(t) {
  const base = mkdtempSync(join(tmpdir(), 'orbit-sync-fx-')); t.after(() => rmSync(base, { recursive: true, force: true }));
  const up = join(base, 'up'), pub = join(base, 'pub');
  const put = (rel, text) => { mkdirSync(join(up, rel, '..'), { recursive: true }); writeFileSync(join(up, rel), text); };
  for (const f of ['scripts/export-public.mjs', 'scripts/public-repo.mjs', 'scripts/public-repo.json', 'scripts/privacy-lint.mjs']) put(f, readFileSync(join(root, f)));
  put('package.json', '{"name":"x","private":true}\n');
  for (const f of ['README', 'SECURITY', 'CONTRIBUTING', 'ARCHITECTURE-public']) put(`docs/public/${f}.md`, `# ${f} orbit-agent-orchestrator\n`);
  put('a.mjs', 'export const a = 1;\n'); put('b.mjs', 'export const b = 1;\n'); put('c.mjs', 'export const c = 1;\n');
  const g = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd }).toString().trim();
  g(base, 'init', '-q', up); g(up, 'add', '-A'); g(up, 'commit', '-qm', 'private history');
  const exportCmd = (...a) => execFileSync(process.execPath, [join(up, 'scripts/export-public.mjs'), ...a], { stdio: 'pipe' }).toString();
  const exportFail = (...a) => { try { exportCmd(...a); } catch (e) { return { code: e.status, err: String(e.stderr) }; } throw new Error('expected failure'); };
  const commitUp = (m) => { g(up, 'add', '-A'); g(up, 'commit', '-qm', m); };
  return { up, pub, put, g, exportCmd, exportFail, commitUp };
}

test('sync adds an ordinary commit on top of the public history and keeps contributions', (t) => {
  const x = fixture(t);
  x.exportCmd(x.pub, '--git');
  assert.equal(x.g(x.pub, 'rev-list', '--count', 'HEAD'), '1');
  // A merged outside PR touches b.mjs; upstream changes a.mjs, adds d.mjs and removes c.mjs.
  writeFileSync(join(x.pub, 'b.mjs'), 'export const b = 2; // from a PR\n'); x.g(x.pub, 'commit', '-qam', 'Merge PR #1');
  x.put('a.mjs', 'export const a = 2;\n'); x.put('d.mjs', 'export const d = 1;\n'); rmSync(join(x.up, 'c.mjs'));
  x.commitUp('private work');
  const out = x.exportCmd('--sync', x.pub);
  assert.match(out, /Synced 3 file\(s\) as one ordinary commit/); assert.match(out, /b\.mjs/);   // b.mjs reported as public-only
  assert.equal(x.g(x.pub, 'rev-list', '--count', 'HEAD'), '3');                               // history kept, one commit added
  assert.equal(x.g(x.pub, 'log', '-1', '--format=%s'), 'Sync from upstream (3 files)');
  assert.equal(x.g(x.pub, 'remote'), '');
  assert.equal(readFileSync(join(x.pub, 'a.mjs'), 'utf8'), 'export const a = 2;\n');
  assert.equal(readFileSync(join(x.pub, 'b.mjs'), 'utf8'), 'export const b = 2; // from a PR\n');   // contribution kept
  assert.ok(existsSync(join(x.pub, 'd.mjs')) && !existsSync(join(x.pub, 'c.mjs')));
  assert.ok(!x.g(x.pub, 'log', '--format=%B').includes('private history'));
  assert.match(x.exportCmd('--sync', x.pub), /Already up to date/);                           // idempotent
  assert.equal(x.g(x.pub, 'rev-list', '--count', 'HEAD'), '3');
});

test('sync refuses and changes nothing when a file changed on both sides', (t) => {
  const x = fixture(t);
  x.exportCmd(x.pub, '--git');
  writeFileSync(join(x.pub, 'a.mjs'), 'export const a = "public";\n'); x.g(x.pub, 'commit', '-qam', 'PR');
  x.put('a.mjs', 'export const a = "private";\n'); x.put('d.mjs', 'export const d = 1;\n'); x.commitUp('p');
  const head = x.g(x.pub, 'rev-parse', 'HEAD');
  const r = x.exportFail('--sync', x.pub);
  assert.equal(r.code, 3); assert.match(r.err, /changed on both sides[\s\S]*a\.mjs/i);
  assert.equal(x.g(x.pub, 'rev-parse', 'HEAD'), head);
  assert.ok(!existsSync(join(x.pub, 'd.mjs')), 'nothing was applied');
  assert.equal(x.g(x.pub, 'status', '--porcelain'), '');
});

test('sync runs the same secret checks, and refuses dirty or foreign repos', (t) => {
  const x = fixture(t);
  x.exportCmd(x.pub, '--git');
  x.put('a.mjs', `export const k = "${['sk', 'ABCDEFGHIJKLMNOPQRSTUV'].join('-')}";\n`); x.commitUp('leak');
  assert.match(x.exportFail('--sync', x.pub).err, /a\.mjs:1: secret pattern/);
  assert.equal(x.g(x.pub, 'rev-list', '--count', 'HEAD'), '1');
  x.put('a.mjs', 'export const a = 3;\n'); x.commitUp('fix');
  writeFileSync(join(x.pub, 'junk.txt'), 'x');
  assert.match(x.exportFail('--sync', x.pub).err, /uncommitted changes/);
  rmSync(join(x.pub, 'junk.txt'));
  rmSync(join(x.pub, '.orbit-sync.json')); x.g(x.pub, 'commit', '-qam', 'drop manifest');
  assert.match(x.exportFail('--sync', x.pub).err, /not created by this export/);
  assert.equal(x.exportFail('--git', '--sync', x.pub).code, 2);
});

test('README media (PNG, GIF) is exported byte for byte and never scanned as text', (t) => {
  const x = fixture(t);
  // Arbitrary binary bytes can decode to letters (0xD0 0x90) or token-like runs; they must not fail the export.
  const gif = Buffer.concat([Buffer.from('GIF89a'), Buffer.from([0xd0, 0x90, 0xd0, 0xb1, 0x00, 0xff]), Buffer.from(`sk-${'A'.repeat(24)}`)]);
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xd0, 0x96]);
  x.put('docs/assets/demo.gif', gif); x.put('docs/assets/shot.png', png); x.commitUp('media');
  x.exportCmd(x.pub, '--git');
  assert.deepEqual(readFileSync(join(x.pub, 'docs/assets/demo.gif')), gif);
  assert.deepEqual(readFileSync(join(x.pub, 'docs/assets/shot.png')), png);
});

test('export refuses a tree that names one of the owner private projects (from the bot state)', { skip }, (t) => {
  const base = mkdtempSync(join(tmpdir(), 'orbit-export-')); t.after(() => rmSync(base, { recursive: true, force: true }));
  const state = join(base, 'state.json');
  // "orchestrator" is a word that certainly appears in the committed sources: it stands in for a private project name.
  writeFileSync(state, JSON.stringify({ privacy: { projects: { orchestrator: { granted: false } } } }));
  let failure;
  try { run(join(base, 'o'), { ORBIT_STATE_FILE: state }); } catch (error) { failure = error; }
  assert.ok(failure, 'the export must fail');
  const report = String(failure.stderr);
  assert.match(report, /private project name/);
  assert.ok(!report.includes('orchestrator:'), 'findings carry file:line and a rule, never the name itself');
  assert.ok(!existsSync(join(base, 'o')), 'a failed export leaves no tree behind');
});
