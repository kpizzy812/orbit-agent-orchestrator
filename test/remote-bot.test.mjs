import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { fakeHost } from './fixtures/remote-host.mjs';

const botPath = fileURLToPath(new URL('../src/bot/bot.mjs', import.meta.url));

// The whole path through the real bot process: a topic with its own worktree, a run on the other host, files, stop, fallback.
// A real bot process whose own machine is busy, with one host behind a fake ssh.
function botWorld(t, { hostClaude = null } = {}) {
  const { dir: home, sshBin, root } = fakeHost(t);
  if (hostClaude) fs.writeFileSync(path.join(root, 'bin', 'claude'), hostClaude, { mode: 0o755 });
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
  return { home, repo, data, git, child, sent, until, stateFile, context, chat, say, answered, log: () => stderr, nextId: () => ++messageId };
}

test('the bot runs a topic session on another host and falls back to its own machine', { skip: process.getuid?.() !== 0, timeout: 100_000 }, async t => {
  const { home, repo, data, git, child, sent, until, stateFile, context, say, answered, log } = botWorld(t);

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
  assert.match(log(), /"alpha":"(unreachable|start failed)"/); // which one depends on the age of the last probe
  assert.doesNotMatch(fs.readFileSync(path.join(home, 'ssh.log'), 'utf8') + log(), /fake-token/);
});

// A CLI that keeps a background command running, so that a further message of the owner goes into the live session.
const WAITING_CLAUDE = `#!/usr/bin/env python3
import json, subprocess, sys
if '--version' in sys.argv: print('9.9.9 (fake)'); sys.exit()
say = lambda o: print(json.dumps(o), flush=True)
say({'type': 'system', 'session_id': 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'})
count = 0
for line in sys.stdin:
    msg = json.loads(line); text = msg['message']['content']; count += 1
    say({'type': 'user', 'isReplay': True, 'uuid': msg.get('uuid'), 'message': msg['message']})
    open('message%d.txt' % count, 'w').write(text)
    for cmd in text.split('\\n'):
        if cmd.startswith('sh '): subprocess.run(cmd[3:], shell=True, check=True, stdout=subprocess.DEVNULL)
    if count == 1: say({'type': 'system', 'subtype': 'task_started', 'task_id': 'bg1'})
    if count == 3: say({'type': 'system', 'subtype': 'task_notification', 'task_id': 'bg1'})
    say({'type': 'result', 'session_id': 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'result': 'TURN %d' % count})
`;

test('a message into a running remote session brings the branch it names before the agent reads it', { skip: process.getuid?.() !== 0, timeout: 150_000 }, async t => {
  const w = botWorld(t, { hostClaude: WAITING_CLAUDE });
  await w.until('start', () => fs.existsSync(w.stateFile));
  w.say('/parallel one', 10);
  await w.until('worktree', () => w.context(20)?.workdir);
  const cwd = w.context(20).workdir;
  w.say('start the long job', 20);
  await w.until('a background task keeps the session open', () => w.answered('Waiting for background'), 30_000);
  // The branch appears only now: nothing but the further message can bring it.
  const late = w.git(w.repo, 'commit-tree', 'main^{tree}', '-p', 'main', '-m', 'late');
  w.git(w.repo, 'branch', 'swarm/late', late);
  const send = async text => {
    const seen = w.sent.length;
    w.say(text, 20);
    const button = () => w.sent.slice(seen).map(s => /"callback_data":"(steer:\d+)"[^]*/.exec(s.text)?.[1]).find(Boolean);
    await w.until('the button', button, 60_000);
    w.child.send({ type: 'update', update: { callback_query: { id: String(w.nextId()), from: { id: 123 }, data: button(), message: { chat: w.chat, message_id: w.nextId(), message_thread_id: 20 } } } });
  };
  await send('take swarm/late\nsh git rev-parse orbit/base/swarm/late > late.txt');
  await send('and finish');
  await w.until('the session ended and its files are here', () => fs.existsSync(path.join(cwd, 'message3.txt')), 90_000);
  const read = file => fs.readFileSync(path.join(cwd, file), 'utf8');
  assert.match(read('message1.txt'), /^\[Git on this host: your folder is branch /);
  assert.equal(read('late.txt').trim(), late, 'the branch was there when the agent read the message');
  assert.match(read('message2.txt'), new RegExp(`^\\[Bases available as git refs: orbit/base/swarm/late \\(${late.slice(0, 8)}\\)\\.\\]\\n\\ntake swarm/late`));
  assert.match(read('message3.txt'), /^and finish/, 'order is kept');
  assert.equal(w.git(w.repo, 'rev-parse', 'swarm/late'), late);
});
