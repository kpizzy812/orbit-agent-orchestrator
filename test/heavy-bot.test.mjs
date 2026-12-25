import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { fakeHost } from './fixtures/remote-host.mjs';

const botPath = fileURLToPath(new URL('../src/bot/bot.mjs', import.meta.url));

// Two saved heavy runs after a restart, one slot here and a host that is down: one runs, the other waits for its end.
test('after a restart this server takes back only as many heavy runs as its limit', { timeout: 100_000 }, async t => {
  const { dir: home, sshBin } = fakeHost(t);
  const projects = path.join(home, 'projects'), data = path.join(home, 'data');
  fs.mkdirSync(data);
  const jobs = {};
  for (const name of ['one', 'two']) {
    const repo = path.join(projects, name);
    fs.mkdirSync(repo, { recursive: true });
    execFileSync('git', ['-C', repo, 'init', '-q', '-b', 'main']);
    jobs[`saved:${name}`] = { active: { id: name === 'one' ? 1 : 2, chatId: 123, threadId: 0, jobKey: `saved:${name}`, projectKey: name, agentId: 'claude', workdir: repo, prompt: `render ${name}`, orchestra: { heavy: true, generation: 'g', mandate: 'g' } } };
  }
  fs.writeFileSync(path.join(data, 'state.json'), JSON.stringify({ jobs, onboarding: { step: 'done' }, orchestra: { enabled: true, generation: 'g', mandate: 'g', agent: 'claude', chatId: 123, threadId: 0 } }));
  const claude = path.join(home, 'claude');
  fs.writeFileSync(claude, `#!/bin/sh
case "$1" in auth) echo '{"loggedIn":true}'; exit ;; --version) echo 9.9.9; exit ;; esac
read -r line
echo start >> ${home}/runs
while [ ! -e ${home}/release ]; do sleep 0.1; done
echo '{"type":"result","session_id":"ffffffff-bbbb-4ccc-8ddd-eeeeeeeeeeee","result":"done"}'
`, { mode: 0o755 });
  fs.writeFileSync(path.join(home, 'down'), '');
  fs.writeFileSync(path.join(home, '.env'), `DEFAULT_AGENT=claude
CLAUDE_BIN=${claude}
CLAUDE_CODE_OAUTH_TOKEN=fake-token
ORBIT_MAX_HEAVY=1
ORBIT_HOSTS=alpha
ORBIT_REMOTE_PROJECTS=one,two
ORBIT_SSH_BIN=${sshBin}
ORBIT_HOST_ALPHA_MAX_HEAVY=2
`);
  const child = spawn(process.execPath, [botPath], { cwd: home, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: { HOME: home, PATH: process.env.PATH, TMPDIR: process.env.TMPDIR || '/tmp', AGY_WORKER_MODE: '1', AGY_ADMIN_MODE: '1', AGY_ADMIN_ENV_FILE: path.join(home, '.env'),
      AGY_BOT_DATA_DIR: data, OWNER_ID: '123', PROJECTS_DIR: projects, DEFAULT_PROJECT: 'one', DEFAULT_AGENT: 'claude' } });
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise(resolve => child.once('exit', resolve)); child.kill('SIGKILL'); await exited;
  });
  let stderr = '', stdout = '', messageId = 100;
  child.stdout.on('data', d => { stdout += d; });
  child.stderr.on('data', d => { stderr += d; });
  child.on('message', request => {
    if (request.type === 'request' && child.connected) child.send({ type: 'response', id: request.id, result: { ok: true, result: { message_id: messageId++ } } }, () => {});
  });
  const runs = () => fs.existsSync(path.join(home, 'runs')) ? fs.readFileSync(path.join(home, 'runs'), 'utf8').trim().split('\n').length : 0;
  const until = async (what, fn, ms = 30_000) => {
    for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 50))) if (fn()) return;
    assert.fail(`${what}\n${stdout.slice(-3000)}\n${fs.readFileSync(path.join(data, 'state.json'), 'utf8').slice(0, 1500)}\n${stderr.slice(-3000)}`);
  };
  await until('first run', () => runs() === 1);
  await new Promise(r => setTimeout(r, 2500));
  assert.equal(runs(), 1, 'the second heavy run waits: one slot here and the host is down');
  fs.writeFileSync(path.join(home, 'release'), '');
  await until('second run after the slot is free', () => runs() === 2);
});
