// Old entries of /tmp and silent session journals: what is ours, what stays, and that a packed session comes back unchanged.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
process.env.ORBIT_LANG = 'en';
const { journalNames, namesInUse, projectPrefixes, removeStaleTmp, staleTmp } = await import('../src/agents/tmp-gc.mjs');
const { expiredJournals, oldJournals, packJournal, packedJournal, restoreJournal } = await import('../src/agents/journals.mjs');
const { sessionFileExists } = await import('../src/agents/claude-pool.mjs');
const { diskRoom } = await import('../src/agents/git-workspaces.mjs');

const DAY = 24 * 3600e3, GB = 1024 ** 3;
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const home = (t) => { const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-clean-'))); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; };

test('only old, unused entries with a proof that our tasks made them may leave /tmp', { skip: !fs.existsSync('/proc/self/fd') }, async (t) => {
  const dir = home(t), root = path.join(dir, 'tmp'), repo = path.join(dir, 'repo');
  write(path.join(repo, 'a.test.js'), "mkdtempSync(join(tmpdir(), 'demo-run-'))\n");
  execFileSync('git', ['init', '-q', repo]);
  execFileSync('git', ['-C', repo, 'add', '-A']);
  write(path.join(dir, 'projects/x/aaaaaaaa-aaaa.jsonl'), `{"cmd":"mkdir ${root}/frames ${root}/clone ${root}/open ${root}/app.lock"} see ${root}/note.\n`);
  for (const name of ['frames', 'clone', 'open', 'demo-run-Ab12Cd', 'demo-run-old', 'foreign']) write(path.join(root, name, 'big.bin'), 'x');
  write(path.join(root, 'clone/repo/.git/HEAD'), 'x');
  write(path.join(root, 'demo-run-Ab12Cd/repo/.git/HEAD'), 'x'); // a repository made by a test
  write(path.join(root, 'app.lock'), 'x');
  write(path.join(root, 'demo-run-Zz99Xx/src/main.ts'), 'the only copy');
  write(path.join(root, 'demo-run-Qq11Ww/node_modules/dep/index.js'), 'installed');
  write(path.join(root, 'note'), 'x');
  const holder = spawn('sleep', ['600'], { cwd: path.join(root, 'open'), stdio: 'ignore' });
  t.after(() => holder.kill('SIGKILL'));
  await new Promise((resolve) => holder.once('spawn', resolve));
  const names = await journalNames([path.join(dir, 'projects')], { root, cache: path.join(dir, 'names.json') });
  assert.deepEqual(Object.keys(names).sort(), ['app.lock', 'clone', 'frames', 'note', 'open']);
  const prefixes = await projectPrefixes([repo]);
  assert.ok(prefixes.has('demo-run-'));
  const options = { root, names, prefixes };
  assert.deepEqual((await staleTmp(options)).stale, []); // fresh
  const later = { ...options, now: Date.now() + 4 * DAY };
  const { stale, kept } = await staleTmp(later);
  assert.deepEqual(stale.map((r) => path.basename(r.path)).sort(), ['demo-run-Ab12Cd', 'demo-run-Qq11Ww', 'frames', 'note']);
  assert.deepEqual(Object.fromEntries(kept.map((r) => [path.basename(r.path), r.why])), { clone: 'git', open: 'used', 'demo-run-old': 'unknown', foreign: 'unknown', 'demo-run-Zz99Xx': 'source' });
  // A name made long before or after the session is somebody else's.
  assert.deepEqual((await staleTmp({ ...later, names: { frames: [[1, 2]] }, prefixes: new Set() })).stale, []);
  assert.equal((await namesInUse(root)).has('open'), true);
  // Changed after the listing: stays.
  assert.equal((await removeStaleTmp(stale, { root })).removed, 0);
  const gone = [];
  assert.equal((await removeStaleTmp(stale, { root, now: later.now, onRemoved: (row) => gone.push(path.basename(row.path)) })).removed, 4);
  assert.equal(gone.length, 4);
  assert.deepEqual(fs.readdirSync(root).sort(), ['app.lock', 'clone', 'demo-run-Zz99Xx', 'demo-run-old', 'foreign', 'open']);
  // The second look reads only what changed, and remembers the rest.
  fs.rmSync(path.join(dir, 'projects'), { recursive: true });
  assert.ok((await journalNames([path.join(dir, 'projects')], { root, cache: path.join(dir, 'names.json') })).frames);
});

test('a silent session is packed, still counts as existing and comes back byte for byte', async (t) => {
  const config = home(t), id = 'bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee', file = path.join(config, 'projects/-root-demo', `${id}.jsonl`);
  const text = Array.from({ length: 9000 }, (_, i) => JSON.stringify({ i, text: `line ${i % 7}` })).join('\n');
  const old = new Date(Date.now() - 5 * DAY);
  const put = (at, body = text) => { write(at, body); fs.utimesSync(at, old, old); };
  put(file);
  put(path.join(config, 'projects/-root-demo/cccccccc-small.jsonl'), 'tiny');
  put(path.join(config, 'projects/-root-demo', id, 'subagents/agent-1.jsonl')); // belongs to the session folder, not a session
  write(path.join(config, 'projects/-root-demo/dddddddd-fresh.jsonl'), text);
  put(path.join(config, 'projects/-root-demo/eeeeeeee-open.jsonl'));
  write(path.join(config, 'sessions/1.json'), JSON.stringify({ pid: process.pid, sessionId: 'eeeeeeee-open' }));
  const rows = await oldJournals(config);
  assert.deepEqual(rows.map((r) => r.id), [id]);
  assert.ok(fs.existsSync(file)); // the list touches nothing
  assert.ok(await packJournal(config, rows[0]) > 0);
  const packed = packedJournal(config, id);
  assert.deepEqual([fs.existsSync(file), packed.target, fs.statSync(packed.file).mode & 0o777], [false, file, 0o600]);
  assert.equal(sessionFileExists(config, id), true);
  assert.deepEqual(await Promise.all([restoreJournal(config, id), restoreJournal(config, id)]), [true, true]);
  assert.equal(fs.readFileSync(file, 'utf8'), text);
  assert.equal(packedJournal(config, id), null);
  assert.deepEqual((await oldJournals(config)).map((r) => r.id), []); // just used: not packed again at once
  assert.deepEqual([await restoreJournal(config, id), sessionFileExists(config, '../x'), packedJournal(config, '../x')], [false, false, null]);
  // A damaged archive is an error and is kept.
  fs.utimesSync(file, old, old);
  await packJournal(config, (await oldJournals(config))[0]);
  const broken = packedJournal(config, id).file;
  fs.truncateSync(broken, 40);
  await assert.rejects(restoreJournal(config, id));
  assert.deepEqual([fs.existsSync(broken), fs.existsSync(file), fs.readdirSync(path.dirname(file)).some((n) => n.endsWith('.tmp'))], [true, false, false]);
});

test('a packed journal is kept for 90 days of silence', async (t) => {
  const config = home(t), id = 'abcdefab-keep', file = path.join(config, 'projects/-x', `${id}.jsonl`);
  write(file, 'x'.repeat(200000));
  const silent = new Date(Date.now() - 80 * DAY);
  fs.utimesSync(file, silent, silent);
  await packJournal(config, (await oldJournals(config))[0]);
  assert.deepEqual(await expiredJournals(config, { keepMs: 90 * DAY }), []);
  assert.deepEqual((await expiredJournals(config, { keepMs: 90 * DAY, now: Date.now() + 11 * DAY })).map((r) => r.id), [id]);
  assert.deepEqual(await expiredJournals(config, { keepMs: 0, now: Date.now() + 999 * DAY }), []);
  const script = fileURLToPath(new URL('../scripts/disk-clean.mjs', import.meta.url)), log = path.join(config, 'removed.jsonl');
  const go = (...args) => execFileSync(process.execPath, [script, 'journals', '--claude', config, ...args], { encoding: 'utf8' });
  assert.match(go('--keep-days', '70'), /Packed journals silent for 70 days: 1, .* would be removed/);
  assert.ok(packedJournal(config, id));
  go('--keep-days', '70', '--apply', '--log', log);
  assert.equal(packedJournal(config, id), null);
  assert.match(fs.readFileSync(log, 'utf8'), /journal-expired/);
});

test('without --apply the script only lists', async (t) => {
  const dir = home(t), id = 'ffffffff-list', file = path.join(dir, '.claude/projects/-x', `${id}.jsonl`);
  write(file, 'x'.repeat(200000));
  fs.utimesSync(file, new Date(Date.now() - 5 * DAY), new Date(Date.now() - 5 * DAY));
  const script = fileURLToPath(new URL('../scripts/disk-clean.mjs', import.meta.url));
  const go = (...args) => execFileSync(process.execPath, [script, ...args], { encoding: 'utf8', env: { ...process.env, HOME: dir } });
  assert.match(go('journals'), /1 would be packed/);
  assert.ok(fs.existsSync(file));
  assert.match(go('journals', '--apply'), /1 packed/);
  assert.equal(fs.existsSync(file), false);
  assert.match(go('--restore', id), /back in place/);
  assert.equal(fs.statSync(file).size, 200000);
});

test('heavy tasks need more room than a new copy; the share in use is counted like df', () => {
  const disk = (free, total = 437) => ({ dir: '/', statfs: () => ({ bsize: GB, blocks: total, bfree: free + 22, bavail: free }) });
  assert.deepEqual([diskRoom({ env: {}, ...disk(38) }).heavyMin / GB, diskRoom({ env: {}, ...disk(5, 40) }).heavyMin / GB], [30, 6]);
  assert.equal(diskRoom({ env: { ORBIT_DISK_HEAVY_MIN_FREE_GB: '50' }, ...disk(38) }).heavyMin, 50 * GB);
  assert.equal(diskRoom({ env: { ORBIT_DISK_MIN_FREE_GB: '0' }, ...disk(1) }).heavyMin, 0); // the guard is off as a whole
  assert.equal(diskRoom({ env: {}, ...disk(38) }).used.toFixed(2), '0.91');
});
