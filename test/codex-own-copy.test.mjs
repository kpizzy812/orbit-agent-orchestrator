import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

const skip = process.getuid?.() !== 0; // the admin worker is root
const OLD = '01a22aa0-c98c-75e2-a4cd-2718e6640c5e';

// The real bot, queue, socket and orchestra-call.mjs; only Telegram and the Codex CLI are replaced.
test('a new Codex task gets its own copy and commits there through the bot; an old session in the shared folder cannot', { skip, timeout: 60_000 }, async (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cxo-'))), dir = path.join(home, 'data'), app = path.join(home, 'projects/app');
  fs.mkdirSync(app, { recursive: true });
  fs.mkdirSync(dir);
  fs.mkdirSync(path.join(home, '.codex/sessions'), { recursive: true });
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'user.name=T', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8' }).trim();
  git(app, 'init', '-q', '-b', 'main'); fs.writeFileSync(path.join(app, 'a.txt'), '1\n'); git(app, 'add', '-A'); git(app, 'commit', '-qm', 'init');
  const codex = path.join(home, 'codex-cli.mjs');
  fs.writeFileSync(codex, `#!/usr/bin/env node
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
const args = process.argv.slice(2);
if (args[0] !== 'exec') process.exit(1);
const id = args[1] === 'resume' ? args[2] : '01a2bf67-4e17-7471-8152-' + String(process.pid).padStart(12, '0');
const say = (e) => console.log(JSON.stringify(e));
fs.writeFileSync(${JSON.stringify(path.join(home, '.codex/sessions'))} + '/rollout-2026-12-29T00-00-00-' + id + '.jsonl', '{}\\n');
say({ type: 'thread.started', thread_id: id });
const file = 'work-' + process.pid + '.txt';
fs.writeFileSync(file, 'x\\n');
const call = spawnSync(process.execPath, [${JSON.stringify(path.resolve('scripts/orchestra-call.mjs'))}], { input: JSON.stringify({ action: 'commit', message: 'Work', files: [file] }), encoding: 'utf8' });
fs.appendFileSync(${JSON.stringify(path.join(home, 'runs'))}, JSON.stringify({ args, id, cwd: process.cwd(), file, exit: call.status, reply: JSON.parse(call.stdout || '{}') }) + '\\n');
say({ type: 'item.completed', item: { type: 'agent_message', text: 'done' } });
say({ type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 8, output_tokens: 1 } });
`, { mode: 0o700 });
  fs.writeFileSync(path.join(home, 'admin.env'), '');
  // The chat has the main folder selected, as after a tap in the branch menu.
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ currentProject: 'app', currentAgent: 'codex', onboarding: { step: 'done' }, workspaceDirs: { 'chat:123:app': app, '123:app': app } }));
  const start = () => spawn(process.execPath, [path.resolve('src/bot/bot.mjs')], { cwd: home, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    env: { HOME: home, PATH: process.env.PATH, TMPDIR: home, OWNER_ID: '123', PROJECTS_DIR: path.join(home, 'projects'), AGY_WORKTREES_DIR: path.join(home, 'wt'), ORBIT_DISK_MIN_FREE_GB: '0', CODEX_BIN: codex, DEFAULT_AGENT: 'codex', ORBIT_LANG: 'en',
      AGY_WORKER_MODE: '1', AGY_ADMIN_MODE: '1', AGY_BOT_DATA_DIR: dir, AGY_ADMIN_ENV_FILE: path.join(home, 'admin.env') } });
  const child = start();
  let again = null;
  t.after(async () => {
    again?.kill('SIGKILL');
    if (child.exitCode === null && child.signalCode === null) await new Promise((resolve) => { child.once('exit', resolve); child.kill('SIGKILL'); });
    fs.rmSync(home, { recursive: true, force: true });
  });
  let errors = '', n = 100;
  child.stderr.on('data', (c) => { errors += c; });
  child.on('message', (m) => { if (m.type === 'request') child.send({ type: 'response', id: m.id, result: { ok: true, result: { message_id: m.id } } }); });
  const runs = () => (fs.existsSync(path.join(home, 'runs')) ? fs.readFileSync(path.join(home, 'runs'), 'utf8').trim().split('\n').map(JSON.parse) : []);
  const state = () => JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  const say = async (text, count) => {
    child.send({ type: 'update', update: { message: { chat: { id: 123, type: 'private' }, from: { id: 123, language_code: 'en' }, text, message_id: n++ } } });
    for (const end = Date.now() + 20_000; runs().length < count || Object.keys(state().jobs || {}).length; await delay(50)) assert.ok(Date.now() < end, `Timed out at "${text}". runs: ${runs().length}\n${errors}`);
    return runs().at(-1);
  };

  const first = await say('add a file', 1);
  assert.ok(first.cwd.startsWith(path.join(home, 'wt/app/')), first.cwd);
  assert.equal(first.exit, 0, JSON.stringify(first.reply));
  const branch = git(first.cwd, 'branch', '--show-current');
  assert.match(branch, /^orbit\/topic-/);
  assert.equal(first.reply.result.branch, branch);
  assert.equal(git(app, 'rev-parse', branch), first.reply.result.commit);
  assert.match(first.args.join(' '), /Commit every 20-30 minutes/);
  assert.equal(git(app, 'rev-list', '--count', 'main'), '1');
  assert.equal(git(app, 'status', '--porcelain'), '');

  // The next message stays with the session and its copy, though the chat still has the main folder selected.
  const second = await say('and one more', 2);
  assert.deepEqual(second.args.slice(0, 3), ['exec', 'resume', first.id]);
  assert.equal(second.cwd, first.cwd);
  assert.equal(git(first.cwd, 'rev-list', '--count', 'main..HEAD'), '2');

  // A new dialog is a new task: another copy and branch, from the main branch.
  child.send({ type: 'update', update: { message: { chat: { id: 123, type: 'private' }, from: { id: 123, language_code: 'en' }, text: '/new', message_id: n++ } } });
  await delay(500);
  const third = await say('something else', 3);
  assert.notEqual(third.args[1], 'resume');
  assert.notEqual(third.cwd, first.cwd);
  assert.equal(git(third.cwd, 'rev-list', '--count', 'main..HEAD'), '1');

  // A session from before, bound to the shared folder.
  child.kill('SIGKILL');
  await new Promise((resolve) => child.once('exit', resolve));
  const saved = state();
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ ...saved, jobs: { j1: { queued: [{ id: 900, jobKey: 'j1', chatId: 123, threadId: 0, projectKey: 'app', agentId: 'codex', workdir: app, explicitConvId: OLD, prompt: 'go on', displayTitle: 'go on' }] } } }));
  fs.writeFileSync(path.join(home, '.codex/sessions', `rollout-2026-12-29T00-00-00-${OLD}.jsonl`), '{}\n');
  again = start();
  again.stderr.on('data', (c) => { errors += c; });
  again.on('message', (m) => { if (m.type === 'request') again.send({ type: 'response', id: m.id, result: { ok: true, result: { message_id: m.id } } }); });
  for (const end = Date.now() + 20_000; runs().length < 4; await delay(50)) assert.ok(Date.now() < end, `Timed out on the old session\n${errors}`);
  const old = runs().at(-1);
  assert.equal(old.cwd, app);
  assert.equal(old.exit, 1);
  assert.match(old.reply.error, /only to a task in a working copy/);
  assert.match(old.args.join(' '), /do not edit files here/);
  assert.equal(git(app, 'rev-list', '--count', 'main'), '1');
});
