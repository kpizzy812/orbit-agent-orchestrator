import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

process.env.ORBIT_LANG = 'en';

test('lq:alt takes a message out of the paused agent queue and starts it on Claude in a new session', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-limit-alt-'));
  const projects = path.join(home, 'projects');
  const dir = path.join(home, '.local/share/agy-bot');
  fs.mkdirSync(path.join(projects, 'app'), { recursive: true });
  fs.mkdirSync(dir, { recursive: true });
  const claudeRuns = path.join(home, 'claude.runs');
  const agyRuns = path.join(home, 'agy.runs');
  const claudeCli = path.join(home, 'claude-cli.mjs');
  const agyCli = path.join(home, 'agy-cli.mjs');

  fs.writeFileSync(claudeCli, `#!/usr/bin/env node
import fs from 'node:fs';
const a = process.argv.slice(2);
let stdin = '';
process.stdin.on('data', c => { stdin += c; });
await new Promise(r => { process.stdin.on('end', r); setTimeout(r, 1500); });
fs.appendFileSync(${JSON.stringify(claudeRuns)}, JSON.stringify({ stdin, args: a }) + '\\n');
console.log(JSON.stringify({ type: 'result', is_error: false, result: 'claude ok', session_id: 'claude-alt-1' }));
`, { mode: 0o700 });
  // The "other" agent is out of limit: it starts a conversation and fails with the limit text.
  fs.writeFileSync(agyCli, `#!/usr/bin/env node
import fs from 'node:fs';
const a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(agyRuns)}, JSON.stringify({ args: a }) + '\\n');
console.log(JSON.stringify({ event: 'init', conversation_id: 'agy-held-1' }));
console.error("You've hit your 5-hour limit · resets 11:59pm (UTC)");
process.exit(1);
`, { mode: 0o700 });

  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ currentProject: 'app', currentAgent: 'agy', onboarding: { step: 'done' } }));
  const child = spawn(process.execPath, [path.resolve('src/bot/bot.mjs')], {
    cwd: home, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    env: { HOME: home, PATH: process.env.PATH, OWNER_ID: '123', PROJECTS_DIR: projects, CLAUDE_BIN: claudeCli, AGY_BIN: agyCli,
      DEFAULT_AGENT: 'agy', AGY_WORKER_MODE: '1', ORBIT_LANG: 'en' },
  });
  t.after(async () => {
    if (child.exitCode === null) await new Promise(resolve => { child.once('exit', resolve); child.kill(); });
    fs.rmSync(home, { recursive: true, force: true });
  });
  let errors = '';
  const sent = [];
  child.stderr.on('data', c => { errors += c; });
  child.on('message', m => {
    if (m.type !== 'request') return;
    if (m.method === 'sendMessage') sent.push(m.payload);
    child.send({ type: 'response', id: m.id, result: { ok: true, result: { message_id: m.id } } });
  });
  const readState = () => JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  const sendText = (text, message_id) => child.send({ type: 'update', update: { message: { chat: { id: 123, type: 'private' }, from: { id: 123 }, text, message_id } } });
  const waitFor = async (fn, ms = 10000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (fn()) return; await delay(40); }
    throw new Error(`Timed out. stderr:\n${errors}\nsent:${JSON.stringify(sent.map(s => s.text))}`);
  };
  const runs = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean) : []);

  sendText('first task', 1);
  await waitFor(() => Object.values(readState().limitQueue?.entries || {}).some(e => e.agentId === 'agy' && e.status === 'waiting'));
  sendText('second task', 2);
  await waitFor(() => sent.some(s => /antigravity limit/i.test(s.text || '') && JSON.stringify(s.reply_markup || {}).includes('lq:alt:')));
  const note = sent.find(s => /antigravity limit/i.test(s.text || '') && JSON.stringify(s.reply_markup || {}).includes('lq:alt:'));
  assert.doesNotMatch(note.text, /Claude/);
  const data = JSON.stringify(note.reply_markup).match(/lq:alt:\d+/)[0];
  assert.equal(runs(claudeRuns).length, 0);

  child.send({ type: 'update', update: { callback_query: { id: 'cb-alt', from: { id: 123 }, data, message: { message_id: 99, chat: { id: 123, type: 'private' } } } } });
  await waitFor(() => runs(claudeRuns).length === 1);
  assert.match(runs(claudeRuns)[0], /second task/);
  assert.equal(runs(agyRuns).length, 1, 'the paused agent was not restarted');
  const st = readState();
  assert.ok(!(st.jobs || {})[Object.keys(st.limitQueue.entries)[0]]?.queued?.some(x => /second task/.test(x.prompt)), 'removed from the paused queue');
});
