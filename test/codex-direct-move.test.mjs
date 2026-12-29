import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

// The admin worker is root; client installs have no Codex proxy to move away from.
const skip = process.getuid?.() !== 0;
const OLD = '9ce50d3f-0000-4000-8000-000000000001';

test('a session started through Claude Code goes on as one new native Codex session', { skip, timeout: 45_000 }, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cxm-')), dir = path.join(home, 'data'), cwd = path.join(home, 'projects/app');
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(path.join(dir, 'logs'), { recursive: true });
  fs.mkdirSync(path.join(home, '.claude/projects/x'), { recursive: true });
  fs.writeFileSync(path.join(home, `.claude/projects/x/${OLD}.jsonl`), '{}\n');
  fs.writeFileSync(path.join(dir, 'logs', `${OLD}.jsonl`), `${JSON.stringify({ role: 'assistant', text: 'the street is finished' })}\n`);
  fs.mkdirSync(path.join(home, '.codex/sessions'), { recursive: true });
  // Stands in for `codex exec`: writes down its arguments and keeps a session file, as the CLI does.
  const codex = path.join(home, 'codex-cli.mjs');
  fs.writeFileSync(codex, `#!/usr/bin/env node
import fs from 'node:fs';
const args = process.argv.slice(2);
if (args[0] !== 'exec') process.exit(1);
fs.appendFileSync(${JSON.stringify(path.join(home, 'runs'))}, JSON.stringify(args) + '\\n');
const id = args[1] === 'resume' ? args[2] : '01a2bf67-4e17-7471-8152-f0945f98c5a8';
fs.writeFileSync(${JSON.stringify(path.join(home, '.codex/sessions'))} + '/rollout-2026-12-29T00-00-00-' + id + '.jsonl', '{}\\n');
for (const e of [{ type: 'thread.started', thread_id: id }, { type: 'item.completed', item: { type: 'agent_message', text: 'done' } }, { type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 8, output_tokens: 1 } }]) console.log(JSON.stringify(e));
`, { mode: 0o700 });
  fs.writeFileSync(path.join(home, 'admin.env'), '');
  const job = (id) => ({ id, jobKey: 'j1', chatId: 123, threadId: 0, projectKey: 'app', agentId: 'codex', workdir: cwd, explicitConvId: OLD, prompt: `message ${id}`, displayTitle: `message ${id}` });
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ currentProject: 'app', currentAgent: 'codex', onboarding: { step: 'done' }, jobs: { j1: { queued: [job(1), job(2)] } } }));
  const child = spawn(process.execPath, [path.resolve('src/bot/bot.mjs')], { cwd: home, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    env: { HOME: home, PATH: process.env.PATH, TMPDIR: home, OWNER_ID: '123', PROJECTS_DIR: path.join(home, 'projects'), CODEX_BIN: codex, DEFAULT_AGENT: 'codex', ORBIT_LANG: 'en',
      AGY_WORKER_MODE: '1', AGY_ADMIN_MODE: '1', AGY_BOT_DATA_DIR: dir, AGY_ADMIN_ENV_FILE: path.join(home, 'admin.env') } });
  t.after(async () => {
    if (child.exitCode === null) await new Promise((resolve) => { child.once('exit', resolve); child.kill('SIGKILL'); });
    fs.rmSync(home, { recursive: true, force: true });
  });
  let errors = '';
  const sent = [];
  child.stderr.on('data', (c) => { errors += c; });
  child.on('message', (m) => {
    if (m.type !== 'request') return;
    if (/^send/.test(m.method)) sent.push(JSON.stringify(m.payload));
    child.send({ type: 'response', id: m.id, result: { ok: true, result: { message_id: m.id } } });
  });
  const runs = () => (fs.existsSync(path.join(home, 'runs')) ? fs.readFileSync(path.join(home, 'runs'), 'utf8').trim().split('\n').map(JSON.parse) : []);
  for (const end = Date.now() + 25_000; runs().length < 2; await delay(50)) assert.ok(Date.now() < end, `Timed out. stderr:\n${errors}\nsent:${sent.join('\n')}`);
  const [first, second] = runs();
  assert.equal(first[1] === 'resume', false);
  assert.match(first.join(' '), /the street is finished/);
  assert.deepEqual(second.slice(0, 3), ['exec', 'resume', '01a2bf67-4e17-7471-8152-f0945f98c5a8']);
  assert.doesNotMatch(second.join(' '), /the street is finished/);
  assert.equal(sent.filter((s) => /Codex now runs directly/.test(s)).length, 1);
});
