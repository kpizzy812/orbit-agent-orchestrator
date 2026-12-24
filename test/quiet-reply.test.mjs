import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

const skip = process.platform === 'win32' && 'fake CLI needs a shebang';

// An automatic turn of the orchestrator answers [QUIET] when there is nothing to say: the owner gets no answer message.
// The unfinished turn is taken up again when the bot starts, so no timer has to be waited for.
async function answerOfTurn(t, answer) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-quiet-'));
  const dir = path.join(home, 'data'), done = path.join(home, 'done'), cli = path.join(home, 'cli.mjs');
  for (const p of [dir, path.join(home, 'projects', 'app')]) fs.mkdirSync(p, { recursive: true });
  fs.writeFileSync(cli, `#!/usr/bin/env node
import fs from 'node:fs';
process.stdin.on('data', () => {});
await new Promise(r => { process.stdin.on('end', r); setTimeout(r, 500); });
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'lead' }));
console.log(JSON.stringify({ type: 'assistant', session_id: 'lead', message: { content: [{ type: 'text', text: ${JSON.stringify(answer)} }] } }));
console.log(JSON.stringify({ type: 'result', is_error: false, result: ${JSON.stringify(answer)}, session_id: 'lead' }));
fs.writeFileSync(${JSON.stringify(done)}, 'done');
`, { mode: 0o700 });
  fs.writeFileSync(path.join(home, 'admin.env'), '');
  const jobKey = 'topic:123:0';
  const orchestra = { generation: 'g1', mandate: 'g1', enabled: true, chatId: 123, threadId: 0, agent: 'claude', convId: null, peers: 'off', events: [], audit: [], approvals: [], meetings: [] };
  const task = { id: 5, jobKey, chatId: 123, threadId: 0, projectKey: '_root', agentId: 'claude', prompt: 'A timer fired', workdir: path.join(home, 'projects'),
    orchestra: { generation: 'g1', mandate: 'g1', leader: true, target: 'orchestrator', automatic: true, chatId: 123, threadId: 0, jobKey, projectKey: '_root', agentId: 'claude' } };
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ currentProject: 'app', currentAgent: 'claude', onboarding: { step: 'done' }, orchestra, jobs: { [jobKey]: { active: task, queued: [] } } }));
  const child = spawn(process.execPath, [path.resolve('src/bot/bot.mjs')], { cwd: home, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    env: { HOME: home, PATH: process.env.PATH, OWNER_ID: '123', PROJECTS_DIR: path.join(home, 'projects'), CLAUDE_BIN: cli, DEFAULT_AGENT: 'claude', ORBIT_LANG: 'en',
      AGY_WORKER_MODE: '1', AGY_ADMIN_MODE: '1', AGY_BOT_DATA_DIR: dir, AGY_ADMIN_ENV_FILE: path.join(home, 'admin.env'), ORBIT_CLI_UPDATE: 'off', ORBIT_UPDATE_CHECK: 'off' } });
  t.after(async () => {
    if (child.exitCode === null) await new Promise(resolve => { child.once('exit', resolve); child.kill(); });
    fs.rmSync(home, { recursive: true, force: true });
  });
  const sent = []; let errors = '';
  child.stderr.on('data', c => { errors += c; });
  child.on('message', m => {
    if (m.type !== 'request') return;
    if (/^(?:send|editMessageText)/.test(m.method) && m.method !== 'sendChatAction') sent.push(JSON.stringify(m.payload));
    child.send({ type: 'response', id: m.id, result: { ok: true, result: { message_id: 1 } } });
  });
  const finished = () => fs.existsSync(done) && !JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')).jobs?.[jobKey]?.active;
  for (const end = Date.now() + 30_000; !finished(); await delay(100)) assert.ok(Date.now() < end, `the turn did not run:\n${errors}`);
  await delay(2500); // the delayed live reply would have gone out by now
  return sent;
}

test('an automatic turn that answers [QUIET] sends nothing', { skip }, async t => {
  const sent = await answerOfTurn(t, '[QUIET]');
  assert.deepEqual(sent.filter(s => /QUIET|✅/.test(s)), []);
});

test('control: the same turn with an ordinary answer is delivered', { skip }, async t => {
  const sent = await answerOfTurn(t, 'Two goals are behind plan.');
  assert.ok(sent.some(s => /Two goals are behind plan/.test(s)), sent.join('\n'));
});
