// A heavy task asleep until the limit resets gives up its slot; woken, it takes one on the server where it really runs.
process.env.ORBIT_LANG = 'en';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { fakeHost } from './fixtures/remote-host.mjs';

const botPath = fileURLToPath(new URL('../src/bot/bot.mjs', import.meta.url));

// The CLI of the host: cut off by the limit while ~/limit exists, else it answers. Every run is noted in ~/runs.
const HOST_CLAUDE = `#!/usr/bin/env python3
import json, os, sys
if '--version' in sys.argv: print('9.9.9 (fake)'); sys.exit()
sid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
say = lambda o: print(json.dumps(o), flush=True)
d = os.path.join(os.environ['CLAUDE_CONFIG_DIR'], 'projects', 'x'); os.makedirs(d, exist_ok=True)
open(os.path.join(d, sid + '.jsonl'), 'a').write(json.dumps({'cwd': os.getcwd()}) + '\\n')
say({'type': 'system', 'session_id': sid, 'cwd': os.getcwd()})
sys.stdin.readline()
cut = os.path.exists(os.path.expanduser('~/limit'))
open(os.path.expanduser('~/runs'), 'a').write(('cut' if cut else 'ok') + '\\n')
raw = "You've hit your 5-hour limit \\u00b7 resets 11:59pm (UTC)"
say({'type': 'result', 'session_id': sid, 'is_error': cut, 'result': raw if cut else 'done on the host'})
sys.exit(1 if cut else 0)
`;

async function run(t, check) {
  const { dir: home, remote, root, sshBin } = fakeHost(t);
  fs.writeFileSync(path.join(root, 'bin', 'claude'), HOST_CLAUDE, { mode: 0o755 });
  fs.writeFileSync(path.join(remote, 'limit'), '');
  // A heavy task goes only to a host that has the heavy tools.
  const shell = path.join(remote, '.cache', 'ms-playwright', 'chromium_headless_shell-1', 'linux');
  fs.mkdirSync(shell, { recursive: true });
  for (const tool of [path.join(root, 'bin', 'blender'), path.join(shell, 'chrome-headless-shell')]) fs.writeFileSync(tool, '#!/bin/sh\n', { mode: 0o755 });
  const projects = path.join(home, 'projects'), data = path.join(home, 'data');
  fs.mkdirSync(data);
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
  const jobs = {}, watch = {}; // as delegation leaves them: a heavy task holds a slot through its watch
  for (const [i, name] of ['near', 'far'].entries()) {
    const repo = path.join(projects, name), tree = path.join(home, `tree-${name}`);
    fs.mkdirSync(repo, { recursive: true });
    git(repo, 'init', '-q', '-b', 'main'); git(repo, 'config', 'user.name', 'Dev'); git(repo, 'config', 'user.email', 'dev@example.com');
    git(repo, 'commit', '-qm', 'initial', '--allow-empty'); git(repo, 'worktree', 'add', '-q', tree, '-b', `work-${name}`);
    const jobKey = `saved:${name}`;
    watch[`w-${name}`] = { at: Date.now(), heavy: true, project: name, agent: 'claude', title: name };
    jobs[jobKey] = { active: null, queued: [{ id: i + 1, chatId: 123, threadId: 0, jobKey, projectKey: name, agentId: 'claude', workdir: tree,
      prompt: `count ${name}`, orchestra: { heavy: true, watchId: `w-${name}`, generation: 'g', mandate: 'g' } }] };
  }
  const stateFile = path.join(data, 'state.json');
  fs.writeFileSync(stateFile, JSON.stringify({ jobs, onboarding: { step: 'done' }, orchestra: { enabled: true, generation: 'g', mandate: 'g', agent: 'claude', chatId: 123, threadId: 0, watch } }));
  // This server: the probe of the limit passes at once, a run of a task waits for the file `release`.
  const claude = path.join(home, 'claude');
  fs.writeFileSync(claude, `#!/bin/sh
case "$1" in auth) echo '{"loggedIn":true}'; exit ;; --version) echo 9.9.9; exit ;; esac
case "$*" in *--no-session-persistence*) echo '{"type":"result","result":"ok"}'; exit ;; esac
read -r line
pwd >> ${home}/here
while [ ! -e ${home}/release ] && [ -e ${home}/claude ]; do sleep 0.1; done # ends with the test folder
echo '{"type":"result","session_id":"ffffffff-bbbb-4ccc-8ddd-eeeeeeeeeeee","result":"done here"}'
`, { mode: 0o755 });
  fs.writeFileSync(path.join(home, '.env'), `DEFAULT_AGENT=claude
CLAUDE_BIN=${claude}
CLAUDE_CODE_OAUTH_TOKEN=fake-token
ORBIT_MAX_HEAVY=1
ORBIT_HOSTS=alpha
ORBIT_REMOTE_PROJECTS=far
ORBIT_SSH_BIN=${sshBin}
ORBIT_HOST_ALPHA_MAX_HEAVY=2
ORBIT_HOST_ALPHA_MIN_FREE_MB=256
ORBIT_HOST_ALPHA_DISK_MAX=98
ORBIT_HOST_ALPHA_MAX_LOAD=8
`);
  const child = spawn(process.execPath, [botPath], { cwd: home, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: { HOME: home, PATH: process.env.PATH, TMPDIR: process.env.TMPDIR || '/tmp', ORBIT_LANG: 'en', AGY_WORKER_MODE: '1', AGY_ADMIN_MODE: '1', AGY_ADMIN_ENV_FILE: path.join(home, '.env'),
      AGY_BOT_DATA_DIR: data, OWNER_ID: '123', PROJECTS_DIR: projects, DEFAULT_PROJECT: 'near', DEFAULT_AGENT: 'claude' } });
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise(resolve => child.once('exit', resolve)); child.kill('SIGKILL'); await exited;
  });
  let log = '', messageId = 100;
  child.stdout.on('data', d => { log += d; });
  child.stderr.on('data', d => { log += d; });
  child.on('message', request => {
    if (request.type === 'request' && child.connected) child.send({ type: 'response', id: request.id, result: { ok: true, result: { message_id: messageId++ } } }, () => {});
  });
  const lines = file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n') : [];
  const state = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const bot = {
    home, remote,
    here: () => lines(path.join(home, 'here')).map(dir => path.basename(dir)),
    there: () => lines(path.join(remote, 'runs')),
    state,
    held: () => state().limitQueue?.entries?.['saved:far']?.status === 'waiting',
    continueNow: () => child.send({ type: 'update', update: { callback_query: { id: 'now', from: { id: 123 }, data: 'lq:now', message: { chat: { id: 123, type: 'private' }, message_id: 500 } } } }),
    until: async (what, fn, ms = 30_000) => {
      for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 50))) { try { if (fn()) return; } catch { /* a write in progress */ } }
      assert.fail(`${what}\n${log.slice(-3000)}\n${fs.readFileSync(stateFile, 'utf8').slice(0, 2000)}`);
    },
  };
  await bot.until('one task runs here, the other is cut off on the host and sleeps', () => bot.here().length === 1 && bot.there().length === 1 && bot.held());
  assert.deepEqual(bot.here(), ['tree-near']);
  fs.rmSync(path.join(remote, 'limit'));
  await check(bot);
}

const opts = { skip: process.getuid?.() !== 0, timeout: 100_000 };

test('a woken task of a host session runs there while the only slot of this server is taken', opts, t => run(t, async bot => {
  bot.continueNow();
  await bot.until('the continuation runs on the host', () => bot.there().length === 2 && !bot.state().jobs['saved:far']);
  assert.deepEqual(bot.there(), ['cut', 'ok']);
  assert.deepEqual(bot.here(), ['tree-near'], 'this server still runs only its own task');
  assert.ok(bot.state().jobs['saved:near']);
}));

test('the host refuses the woken task: it waits for the slot of this server and is not lost', opts, t => run(t, async bot => {
  fs.writeFileSync(path.join(bot.home, 'down'), '');
  bot.continueNow();
  await new Promise(r => setTimeout(r, 8000));
  assert.deepEqual(bot.here(), ['tree-near'], 'the limit of this server holds');
  assert.equal(bot.there().length, 1);
  assert.ok(bot.state().jobs['saved:far']?.active, 'the task is kept');
  fs.writeFileSync(path.join(bot.home, 'release'), '');
  // Either it already waits for the slot, or it still sleeps because no place was found: then the next tick takes it.
  if (bot.held()) { await bot.until('the first task is over', () => !bot.state().jobs['saved:near']); bot.continueNow(); }
  await bot.until('the continuation runs here', () => bot.here().length === 2 && !bot.state().jobs['saved:far']);
  await new Promise(r => setTimeout(r, 1000));
  assert.deepEqual(bot.here(), ['tree-near', 'tree-far'], 'once');
  assert.equal(bot.there().length, 1);
}));
