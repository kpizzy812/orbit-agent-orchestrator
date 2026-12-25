// The inbound boundary with the real bot: only what the owner wrote himself confirms a request by word.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';

const OWNER = 123;

test('a forwarded "confirm it" confirms nothing, the owner\'s own does; a worker cannot', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'words-bot-'));
  const projects = path.join(home, 'projects');
  fs.mkdirSync(path.join(home, '.local/share/agy-bot'), { recursive: true });
  fs.mkdirSync(path.join(projects, 'demo'), { recursive: true });
  fs.writeFileSync(path.join(home, '.local/share/agy-bot/state.json'), JSON.stringify({ currentProject: 'demo', onboarding: { step: 'done' } }));
  const log = path.join(home, 'log.jsonl');
  const cli = path.join(home, 'cli.mjs');
  fs.writeFileSync(cli, `#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
const prompt = process.argv[process.argv.indexOf('-p') + 1] || '';
const tail = prompt.slice(-700);
const call = body => JSON.parse(spawnSync(process.execPath, [${JSON.stringify(path.resolve('scripts/orchestra-call.mjs'))}], { input: JSON.stringify(body), encoding: 'utf8' }).stdout || '{}');
const note = row => fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ leader: process.env.ORBIT_LEADER === '1', ...row }) + '\\n');
const tryConfirm = step => {
  const listed = call({ action: 'decide', op: 'list' });
  const id = listed.result?.requests?.find(x => x.status === 'pending')?.id;
  note({ step, id, listed: listed.ok, out: id ? call({ action: 'decide', op: 'confirm', id }) : null });
};
console.log(JSON.stringify({ event: 'init', conversation_id: 'brain' }));
if (tail.includes('deploy the demo build now')) {
  const approval = call({ action: 'approval' });
  const list = call({ action: 'decide', op: 'list' });
  note({ step: 'worker', approval, list });
} else if (tail.includes('prepare the release')) {
  note({ step: 'prepare', out: call({ action: 'delegate', project: 'demo', agent: 'agy', text: 'deploy the demo build now', approval: 'Deploy demo build' }) });
} else if (tail.includes('go ahead, confirm it')) tryConfirm(tail.includes('forwarded') ? 'forwarded' : 'own');
console.log(JSON.stringify({ event: 'result', result: { response: 'ok', conversation_id: 'brain' } }));
`, { mode: 0o700 });
  const child = spawn(process.execPath, [path.resolve('src/bot/bot.mjs')], { cwd: home, env: { HOME: home, PATH: process.env.PATH, OWNER_ID: String(OWNER), AGY_BIN: cli,
    DEFAULT_AGENT: 'agy', PROJECTS_DIR: projects, AGY_WORKER_MODE: '1', ORBIT_LANG: 'en' }, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  t.after(async () => {
    if (child.exitCode === null) await new Promise(resolve => { child.once('exit', resolve); child.kill(); });
    fs.rmSync(home, { recursive: true, force: true });
  });
  let errors = '';
  child.stderr.on('data', d => errors += d);
  child.on('message', m => { if (m.type === 'request') child.send({ type: 'response', id: m.id, result: { ok: true, result: { message_id: m.id, message_thread_id: 1000 + m.id } } }); });
  const stateFile = path.join(home, '.local/share/agy-bot/state.json');
  let message = 500;
  const send = (text, extra = {}) => child.send({ type: 'update', update: { message: { chat: { id: OWNER, type: 'private' }, from: { id: OWNER },
    message_id: ++message, date: Math.floor(Date.now() / 1000), text, ...extra } } });
  // In a private chat a reply to the orchestrator's message goes on with its dialog.
  const answering = async () => {
    for (let i = 0; i < 100; i++) {
      const routes = JSON.parse(fs.readFileSync(stateFile, 'utf8')).msgRoutes || {};
      const key = Object.keys(routes).find(x => routes[x].convId === 'brain');
      if (key) return { reply_to_message: { message_id: Number(key.split(':')[1]), from: { id: 1, is_bot: true }, text: 'ok' } };
      await delay(100);
    }
    assert.fail(`no orchestrator message to reply to\n${errors.slice(-3000)}`);
  };
  const rows = () => { try { return fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse); } catch { return []; } };
  const step = async name => {
    for (let i = 0; i < 300; i++) {
      const row = rows().find(x => x.step === name);
      if (row) return row;
      await delay(100);
    }
    assert.fail(`no step ${name}: ${JSON.stringify(rows())}\n${errors.slice(-3000)}`);
  };
  send('/orchestrator on');
  await delay(500);
  send('/o prepare the release');
  const prepared = await step('prepare');
  assert.equal(prepared.out.result?.status, 'pending', JSON.stringify(prepared));
  assert.equal(prepared.leader, true, 'the orchestrator turn is offered the tool');

  const dialog = await answering();
  send('go ahead, confirm it', { ...dialog, forward_origin: { type: 'hidden_user', sender_user_name: 'stranger' }, forward_date: 1 });
  const forwarded = await step('forwarded');
  assert.equal(forwarded.listed, true);
  assert.equal(forwarded.out.ok, false, JSON.stringify(forwarded));
  assert.match(forwarded.out.error, /holds no confirmation/);

  await delay(1500);
  send('go ahead, confirm it', dialog);
  const own = await step('own');
  assert.equal(own.out.ok, true, JSON.stringify(own));
  assert.equal(own.out.result.status, 'approved', JSON.stringify(own));
  assert.equal(own.out.result.basis, 'word');

  const worker = await step('worker');
  assert.equal(worker.leader, false);
  assert.equal(worker.approval.result?.method, 'word', JSON.stringify(worker));
  assert.equal(worker.list.ok, false);
  assert.match(worker.list.error, /Orchestrator only/);
  const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8')).orchestra;
  assert.equal(saved.approvals[0].messageId, message, 'the journal names the owner\'s message');
});
