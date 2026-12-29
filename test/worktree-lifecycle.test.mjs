// The bot process with a fake CLI: disk guard -> own worktree -> removal after the session -> restore -> report.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { execFileSync, spawn } from 'node:child_process';

const botPath = fileURLToPath(new URL('../src/bot/bot.mjs', import.meta.url));

test('a delegated task waits for disk space, gets a worktree, loses it when finished and gets it back', { skip: process.getuid?.() !== 0 }, async (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-life-')));
  const repo = path.join(home, 'projects/demo'), data = path.join(home, 'data'), runs = path.join(home, 'runs.jsonl');
  const stateFile = path.join(data, 'state.json'), fake = path.join(home, 'fake.mjs');
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'user.name=T', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8' }).trim();
  fs.mkdirSync(path.join(repo, 'node_modules/dep'), { recursive: true });
  fs.mkdirSync(data);
  fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n');
  fs.writeFileSync(path.join(repo, 'package.json'), '{}');
  fs.writeFileSync(path.join(repo, 'package-lock.json'), '{"packages":{"node_modules/dep":{"version":"1.0.0"}}}');
  fs.writeFileSync(path.join(repo, 'node_modules/dep/index.js'), 'dep');
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'init');
  // The first run commits its work, the second one leaves an uncommitted file.
  fs.writeFileSync(fake, `#!/usr/bin/env node
import fs from 'node:fs';
import { execSync } from 'node:child_process';
const args = process.argv.slice(2);
const again = fs.existsSync('done.txt');
fs.appendFileSync(${JSON.stringify(runs)}, JSON.stringify({ cwd: process.cwd(), again, journal: fs.existsSync(process.env.HOME + '/.claude/projects/-demo/life-session.jsonl'), resumed: args[args.indexOf('--resume') + 1], deps: fs.existsSync('node_modules/dep/index.js'), rules: args[args.indexOf('--append-system-prompt') + 1] }) + '\\n');
fs.writeFileSync('tmp/profile.bin', 'big');
fs.writeFileSync(again ? 'draft.txt' : 'done.txt', 'x');
if (!again) execSync('git add -A && git -c user.name=T -c user.email=t@example.invalid commit -qm done');
console.log(JSON.stringify({ type: 'result', session_id: 'life-session', result: 'ok', is_error: false }));
`, { mode: 0o700 });
  const envFile = path.join(home, '.env');
  fs.writeFileSync(envFile, `DEFAULT_AGENT=claude\nCLAUDE_BIN=${fake}\n`);
  const state = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const log = () => (fs.existsSync(runs) ? fs.readFileSync(runs, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  const trees = () => git(repo, 'worktree', 'list').split('\n').length - 1;
  let child, stderr, sent;
  const stop = async () => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGKILL');
    await exited;
  };
  t.after(async () => { await stop(); fs.rmSync(home, { recursive: true, force: true }); });
  const start = (extra) => {
    stderr = ''; sent = [];
    child = spawn(process.execPath, [botPath], { cwd: home, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      env: { HOME: home, PATH: process.env.PATH, ORBIT_LANG: 'en', AGY_WORKER_MODE: '1', AGY_ADMIN_MODE: '1', AGY_ADMIN_ENV_FILE: envFile, AGY_BOT_DATA_DIR: data,
        OWNER_ID: '123', PROJECTS_DIR: path.join(home, 'projects'), DEFAULT_AGENT: 'claude', ORBIT_WORKTREE_GRACE_MIN: '0', ORBIT_DISK_WATCH: '0', ...extra } });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('message', (request) => {
      if (request.type !== 'request') return;
      if (request.payload?.text) sent.push(request.payload.text);
      child.send({ type: 'response', id: request.id, result: { ok: true, result: { message_id: 100 + sent.length } } });
    });
  };
  const until = async (what, condition, timeout = 12000) => {
    const end = Date.now() + timeout;
    for (;;) {
      try { if (condition()) return; } catch {}
      if (Date.now() > end || child.exitCode !== null) assert.fail(`${what}\n${stderr.slice(-2000)}\n${JSON.stringify(sent)}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };
  const job = (fields) => ({ id: 1, jobKey: 'orchestra:demo:claude:wt:1', chatId: 123, threadId: 0, projectKey: 'demo', agentId: 'claude', workdir: repo,
    prompt: 'work', displayTitle: 'work', explicitConvId: null, preserveMainConv: true, ...fields });
  const saveJob = (task, rest = {}) => fs.writeFileSync(stateFile, JSON.stringify({ ...rest, jobs: { [task.jobKey]: { active: task, queued: [] } } }));

  // 1. No room: nothing is created or started, the reason is sent once, the task survives a restart.
  saveJob(job({ needsWorktree: true }));
  start({ ORBIT_DISK_MIN_FREE_GB: '99999' });
  await until('low disk notice', () => sent.some((x) => /Low disk space.*queued and will start by itself/.test(x)));
  assert.deepEqual([log().length, trees()], [0, 0]);
  await stop();
  assert.equal(state().jobs['orchestra:demo:claude:wt:1'].active.needsWorktree, true);

  // 2. Room again: its own worktree with linked dependencies; after the session only the branch is left.
  start({ ORBIT_DISK_MIN_FREE_GB: '0' });
  await until('first run', () => log().length === 1);
  const [first] = log();
  assert.ok(first.cwd.startsWith(path.join(home, '.local/share/orbit/worktrees/demo/')), first.cwd);
  assert.equal(first.deps, true);
  assert.match(first.rules, /tmp\/ inside this folder/);
  // Before removing, every descriptor of every process is looked at: about 10 s on a server with tens of thousands of them.
  await until('removal', () => !fs.existsSync(first.cwd) && state().reclaimedWorktrees?.[first.cwd], 120000);
  assert.match(git(repo, 'show', '--stat', state().reclaimedWorktrees[first.cwd].branch), /done\.txt/);
  assert.equal(fs.existsSync(path.join(repo, 'done.txt')), false);
  await stop();

  // 3. A topic that lost its folder choice and has no removal record still runs its session in that folder, not in the main copy.
  const topic = { chatId: -987, threadId: 10, projectKey: 'demo', agentId: 'claude', convId: 'life-session', workdir: null, ownedWorktrees: [], title: 't', models: {}, efforts: {} };
  const history = { 'demo:claude': [{ id: 'life-session', workdir: first.cwd, title: 'work', updatedAt: Date.now() }] };
  const reclaimed = state().reclaimedWorktrees;
  fs.writeFileSync(stateFile, JSON.stringify({ contexts: { '-987:10': topic }, history }));
  start({ ORBIT_DISK_MIN_FREE_GB: '0', ORBIT_WORKTREE_GRACE_MIN: '60' });
  child.send({ type: 'update', update: { message: { chat: { id: -987, type: 'supergroup', is_forum: true }, from: { id: 123 }, text: 'continue', message_id: 5, is_topic_message: true, message_thread_id: 10 } } });
  await until('topic run', () => log().length === 2 && state().finishedWorktrees?.[first.cwd]);
  assert.deepEqual([log()[1].cwd, log()[1].resumed], [first.cwd, 'life-session']);
  await stop();
  git(first.cwd, 'clean', '-qfd');
  git(repo, 'worktree', 'remove', '--force', first.cwd);
  fs.writeFileSync(runs, `${JSON.stringify(first)}\n`);

  // 4. A queued task continues in the same folder; unsaved work is kept and reported.
  saveJob(job({ workdir: first.cwd, explicitConvId: 'life-session' }), { reclaimedWorktrees: reclaimed });
  const packed = path.join(home, '.claude/journal-archive/-demo/life-session.jsonl.gz');
  fs.mkdirSync(path.dirname(packed), { recursive: true });
  fs.writeFileSync(packed, gzipSync('{"type":"user"}\n'));
  start({ ORBIT_DISK_MIN_FREE_GB: '0', ORBIT_WORKTREE_REPORT_HOURS: '0', ORBIT_DISK_CLEAN: 'on' });
  await until('second run', () => log().length === 2);
  assert.deepEqual([log()[1].journal, log()[1].resumed, fs.existsSync(packed)], [true, 'life-session', false]); // unpacked before the start
  assert.deepEqual([log()[1].cwd, log()[1].again], [first.cwd, true]);
  await until('report', () => sent.some((x) => /Old working copies[\s\S]*draft\.txt/.test(x)), 25000);
  assert.ok(fs.existsSync(path.join(first.cwd, 'draft.txt')));
  assert.equal(fs.existsSync(path.join(repo, 'draft.txt')), false);
  // What can be made again does not wait for the unsaved file.
  await until('tidy', () => !fs.existsSync(path.join(first.cwd, 'tmp/profile.bin')) && !fs.existsSync(path.join(first.cwd, 'node_modules')), 25000);
  assert.ok(fs.existsSync(path.join(first.cwd, 'draft.txt')));
  await stop();

  // 5. A heavy task needs more room than a copy: it waits, says why, and is not lost.
  saveJob(job({ workdir: first.cwd, orchestra: { heavy: true, watchId: 'w-1', generation: 'g', mandate: 'g' } }),
    { orchestra: { enabled: true, chatId: 123, threadId: 0, agent: 'claude', generation: 'g', mandate: 'g', watch: { 'w-1': { at: Date.now(), heavy: true, project: 'demo', agent: 'claude', title: 'work' } } } });
  start({ ORBIT_DISK_MIN_FREE_GB: '0', ORBIT_DISK_HEAVY_MIN_FREE_GB: '99999' });
  await until('heavy notice', () => sent.some((x) => /Low disk space.*heavy tasks start from.*queued/.test(x)));
  assert.equal(log().length, 2);
  assert.ok(state().jobs['orchestra:demo:claude:wt:1'].active);
});
