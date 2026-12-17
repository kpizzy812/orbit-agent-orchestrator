import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

// The real bot process with a fake Telegram (IPC) and a fake agent CLI that records where it was started.
async function run(t, { privacy, text = 'hello', project = 'vault', agent = 'agy' }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-'));
  const projects = path.join(home, 'projects');
  const dir = path.join(home, '.local/share/agy-bot');
  fs.mkdirSync(path.join(projects, project), { recursive: true });
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ currentProject: project, currentAgent: agent, onboarding: { step: 'done' }, ...(privacy ? { privacy } : {}) }));
  const cli = path.join(home, 'cli.mjs');
  fs.writeFileSync(cli, `#!/usr/bin/env node
import fs from 'node:fs';
fs.appendFileSync(process.env.HOME + '/runs', process.cwd() + '\\n');
console.log(JSON.stringify({ event: 'init', conversation_id: 'c1' }));
console.log(JSON.stringify({ event: 'result', result: { response: 'agent answer', conversation_id: 'c1' } }));
`, { mode: 0o700 });
  const child = spawn(process.execPath, [path.resolve('src/bot/bot.mjs')], { cwd: home, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    env: { HOME: home, PATH: process.env.PATH, OWNER_ID: '123', AGY_BIN: cli, DEFAULT_AGENT: 'agy', PROJECTS_DIR: projects, AGY_WORKER_MODE: '1' } });
  t.after(async () => {
    if (child.exitCode === null) await new Promise(resolve => { child.once('exit', resolve); child.kill(); });
    fs.rmSync(home, { recursive: true, force: true });
  });
  let errors = '';
  const sent = [];
  child.stderr.on('data', chunk => { errors += chunk; });
  child.on('message', message => {
    if (message.type !== 'request') return;
    if (message.method === 'sendMessage') sent.push(message.payload);
    child.send({ type: 'response', id: message.id, result: { ok: true, result: { message_id: message.id } } });
  });
  child.send({ type: 'update', update: { message: { chat: { id: 123, type: 'private' }, from: { id: 123 }, text, message_id: 7 } } });
  const runsFile = path.join(home, 'runs');
  for (let i = 0; i < 100 && !fs.existsSync(runsFile) && !sent.some(m => /private/i.test(m.text || '')); i++) await delay(30);
  await delay(250);
  const runs = fs.existsSync(runsFile) ? fs.readFileSync(runsFile, 'utf8').trim().split('\n') : [];
  return { runs, sent, errors, projects, state: () => JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')) };
}

test('a message in a private project never starts a cloud agent and tells the owner why', async (t) => {
  const result = await run(t, { privacy: { projects: { vault: { granted: false } } } });
  assert.deepEqual(result.runs, [], result.errors);
  const notice = result.sent.find(m => /private/i.test(m.text || ''));
  assert.ok(notice, JSON.stringify(result.sent.map(m => m.text)));
  assert.match(notice.text, /nothing was sent to it/);
  const data = notice.reply_markup.inline_keyboard.flat().map(b => b.callback_data);
  assert.deepEqual(data, ['priv:use', 'priv:menu']);
});

test('the same message runs normally in a public project and after an explicit cloud grant', async (t) => {
  const open = await run(t, { privacy: { projects: { other: { granted: false } } } });
  assert.equal(open.runs.length, 1, open.errors);
  assert.ok(open.runs[0].endsWith('/vault'));
  const granted = await run(t, { privacy: { projects: { vault: { granted: true } } } });
  assert.equal(granted.runs.length, 1, granted.errors);
  assert.ok(!granted.sent.some(m => /is private/i.test(m.text || '')));
});

test('a damaged private-project list stops the bot instead of silently turning the privacy off', async (t) => {
  for (const privacy of ['oops', [], { projects: 'oops' }, { projects: ['vault'] }]) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-bad-'));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const dir = path.join(home, '.local/share/agy-bot');
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(path.join(home, 'projects'));
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ onboarding: { step: 'done' }, privacy }));
    const child = spawn(process.execPath, [path.resolve('src/bot/bot.mjs')], { cwd: home, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      env: { HOME: home, PATH: process.env.PATH, OWNER_ID: '123', PROJECTS_DIR: path.join(home, 'projects'), AGY_WORKER_MODE: '1' } });
    let errors = '';
    child.stderr.on('data', chunk => { errors += chunk; });
    const code = await new Promise(resolve => child.once('exit', resolve));
    assert.notEqual(code, 0, JSON.stringify(privacy));
    assert.match(errors, /Cannot load state\.json/);
  }
});

test('the private contour menu is for the administrator; a guest instance gets a clear refusal', async (t) => {
  const result = await run(t, { text: '/private on' });
  assert.ok(result.sent.some(m => /administrator only/i.test(m.text || '')), JSON.stringify(result.sent.map(m => m.text)));
  assert.equal(result.state().privacy?.projects && Object.keys(result.state().privacy.projects).length, 0);
});
