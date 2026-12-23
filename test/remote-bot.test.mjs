import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { fakeHost } from './fixtures/remote-host.mjs';

const botPath = fileURLToPath(new URL('../src/bot/bot.mjs', import.meta.url));

// The whole path through the real bot process: a topic with its own worktree, a run on the other host, files, stop, fallback.
test('the bot runs a topic session on another host and falls back to its own machine', { skip: process.getuid?.() !== 0, timeout: 100_000 }, async t => {
  const { dir: home, sshBin } = fakeHost(t);
  const projects = path.join(home, 'projects'), repo = path.join(projects, 'demo'), data = path.join(home, 'data');
  fs.mkdirSync(repo, { recursive: true }); fs.mkdirSync(data);
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'Dev'); git(repo, 'config', 'user.email', 'dev@example.com');
  fs.writeFileSync(path.join(repo, 'file.txt'), 'initial\n');
  git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'initial');
  const localClaude = path.join(home, 'local-claude');
  fs.writeFileSync(localClaude, `#!/bin/sh
case "$1" in auth) echo '{"loggedIn":true}'; exit ;; --version) echo 9.9.9; exit ;; esac
read -r line
touch ${home}/ran-here
echo '{"type":"result","session_id":"ffffffff-bbbb-4ccc-8ddd-eeeeeeeeeeee","result":"LOCAL answer"}'
`, { mode: 0o755 });
  fs.writeFileSync(path.join(home, 'busy.mjs'), "import os from 'node:os'; os.loadavg = () => [900, 900, 900];");
  fs.writeFileSync(path.join(home, '.env'), `DEFAULT_AGENT=claude
CLAUDE_BIN=${localClaude}
CLAUDE_CODE_OAUTH_TOKEN=fake-token
ORBIT_HOSTS=alpha
ORBIT_REMOTE_PROJECTS=demo
ORBIT_SSH_BIN=${sshBin}
ORBIT_HOST_ALPHA_MIN_FREE_MB=256
ORBIT_HOST_ALPHA_DISK_MAX=98
ORBIT_HOST_ALPHA_MAX_LOAD=8
`);
  const child = spawn(process.execPath, ['--import', path.join(home, 'busy.mjs'), botPath], { cwd: home, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    env: { HOME: home, PATH: process.env.PATH, TMPDIR: process.env.TMPDIR || '/tmp', AGY_WORKER_MODE: '1', AGY_ADMIN_MODE: '1', AGY_ADMIN_ENV_FILE: path.join(home, '.env'),
      AGY_BOT_DATA_DIR: data, OWNER_ID: '123', PROJECTS_DIR: projects, DEFAULT_PROJECT: 'demo', DEFAULT_AGENT: 'claude' } });
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise(resolve => child.once('exit', resolve)); child.kill('SIGKILL'); await exited;
  });
  let stderr = '', thread = 20, messageId = 100;
  const sent = [];
  child.stderr.on('data', d => { stderr += d; });
  child.on('message', request => {
    if (request.type !== 'request') return;
    sent.push({ method: request.method, text: JSON.stringify(request.payload) });
    const result = request.method === 'createForumTopic' ? { message_thread_id: thread++ } : { message_id: messageId++ };
    if (child.connected) child.send({ type: 'response', id: request.id, result: { ok: true, result } }, () => {});
  });
  const until = async (what, fn, ms = 12_000) => {
    for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 30))) if (fn()) return;
    assert.fail(`${what}\n${stderr.slice(-3000)}\n${sent.map(s => `${s.method} ${s.text.slice(0, 300)}`).join('\n').slice(-3000)}`);
  };
  const stateFile = path.join(data, 'state.json');
  const context = id => { try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')).contexts[`-987:${id}`]; } catch { return null; } };
  const chat = { id: -987, type: 'supergroup', is_forum: true };
  const say = (text, id) => child.send({ type: 'update', update: { message: { chat, from: { id: 123 }, text, message_id: ++messageId, is_topic_message: true, message_thread_id: id } } });
  const answered = text => sent.some(s => s.text.includes(text));

  await until('start', () => fs.existsSync(stateFile));
  say('/parallel one', 10);
  await until('worktree', () => context(20)?.workdir);
  const cwd = context(20).workdir;
  say('sh echo made > made.txt && git add made.txt && git commit -qm made && echo draft > draft.txt', 20);
  await until('remote answer', () => answered('REMOTE'));
  assert.ok(answered('alpha'), 'the status names the host');
  assert.ok(answered(`REMOTE ${cwd}`), 'paths are shown as on this machine');
  assert.equal(git(cwd, 'log', '-1', '--format=%s'), 'made');
  assert.equal(git(cwd, 'status', '--porcelain'), '?? draft.txt');

  // The same session again: resumed on the host, sends a file from there, then is stopped by the owner.
  sent.length = 0;
  say('sh echo report > report.txt\nsend report.txt', 20);
  await until('answer', () => answered('REMOTE'));
  assert.ok(answered('RESUMED'));
  assert.ok(sent.some(s => s.method === 'sendDocument' && s.text.includes(Buffer.from('report\n').toString('base64'))), 'the file came from the host');
  await until('collected', () => fs.existsSync(path.join(cwd, 'report.txt')));

  sent.length = 0;
  await until('idle', () => { const s = JSON.parse(fs.readFileSync(stateFile, 'utf8')); return !Object.keys(s.jobs || {}).length && !Object.values(s.remote.workspaces)[0].pending; });
  say('sh echo half > half.txt\nhang', 20);
  await until('running', () => { const s = JSON.parse(fs.readFileSync(stateFile, 'utf8')); return Object.values(s.remote.workspaces)[0].pending; });
  await new Promise(r => setTimeout(r, 1500));
  say('/stop', 20);
  await until('stopped work is here', () => fs.existsSync(path.join(cwd, 'half.txt')));

  // The host disappears: a new task runs on this machine.
  fs.writeFileSync(path.join(home, 'down'), '');
  say('/parallel two', 10);
  await until('second topic', () => context(21)?.workdir);
  say('hello', 21);
  await until('local run', () => fs.existsSync(path.join(home, 'ran-here'))); // the answer itself may wait for the group rate limit
  assert.match(stderr, /"alpha":"(unreachable|start failed)"/); // which one depends on the age of the last probe
  assert.doesNotMatch(fs.readFileSync(path.join(home, 'ssh.log'), 'utf8') + stderr, /fake-token/);
});
