import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

// For a before/after replay, point this at an unchanged bot entrypoint beside bot.mjs.
const botPath = process.env.ORBIT_VOICE_LATENCY_BOT || fileURLToPath(new URL('../src/bot/bot.mjs', import.meta.url));
const owner = { id: 123, language_code: 'en' };
const chat = { id: 123, type: 'private' };
const baseline = process.env.ORBIT_VOICE_LATENCY_BASELINE === '1';

async function replay(t, { overlap = false, holdStatus = false, discard = false } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-voice-latency-'));
  const admin = process.getuid?.() === 0;
  const data = admin ? path.join(dir, 'data') : path.join(dir, '.local/share/agy-bot');
  const projects = path.join(dir, 'projects');
  const envFile = path.join(dir, 'worker.env');
  const cli = path.join(dir, 'agent.mjs');
  const preload = path.join(dir, 'mock.mjs');
  const ready = path.join(dir, 'first-cli-ready');
  const helperReady = path.join(dir, 'helper-ready');
  const helper = `process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(${JSON.stringify(helperReady)}, String(process.pid)); setTimeout(() => {}, 8000);`;
  await fs.mkdir(data, { recursive: true });
  await fs.mkdir(path.join(projects, 'fixture'), { recursive: true });
  // A client worker (not root) takes speech keys only from its own voice.env, never from the server environment.
  if (!admin) await fs.writeFile(path.join(data, 'voice.env'), 'STT_API_KEY=fixture-key\n', { mode: 0o600 });
  await fs.writeFile(path.join(data, 'state.json'), JSON.stringify({
    onboarding: { step: 'done' }, currentProject: 'fixture', currentAgent: 'claude',
  }));
  await fs.writeFile(envFile, '');
  await fs.writeFile(cli, `#!${process.execPath}
import fs from 'node:fs';
import { spawn } from 'node:child_process';
const args = process.argv.slice(2);
if (args.includes('models') || args.includes('--version')) process.exit(0);
const prompt = args.includes('--input-format')
  ? await new Promise(resolve => process.stdin.once('data', chunk => {
      process.stdin.pause();
      const message = JSON.parse(String(chunk).trim().split('\\n')[0]).message;
      resolve(typeof message.content === 'string' ? message.content : message.content[0].text);
    }))
  : args[args.indexOf('-p')+1];
if (prompt.startsWith('Listen to the audio file')) {
  const bytes = fs.readFileSync(prompt.match(/audio file (.*?) with/u)[1]);
  const first = bytes[0] === 1;
  setTimeout(() => console.log(JSON.stringify({event:'result', result:{response: first ? 'First request' : 'Second request'}})), first ? ${overlap ? 1800 : 25} : 900);
} else if (prompt.includes('First request')) {
  process.on('SIGTERM', () => console.error('fixture-term'));
  console.log(JSON.stringify({type:'system',subtype:'init',session_id:'fixture-session'}));
  ${holdStatus && admin ? `spawn(process.execPath, ['-e', ${JSON.stringify(helper)}], { stdio: ['ignore', 'inherit', 'inherit'] });` : ''}
  fs.writeFileSync(${JSON.stringify(ready)}, 'ready');
  setTimeout(() => {}, 8000);
} else {
  console.log(JSON.stringify({type:'result',result:prompt}));
}
`, { mode: 0o700 });
  await fs.writeFile(preload, `
import { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
const spawn = ChildProcess.prototype.spawn;
ChildProcess.prototype.spawn = function(options) {
  const result = spawn.call(this, options);
  if (this.spawnargs?.includes(${JSON.stringify(cli)})) {
    const media = this.spawnargs.find(a => a.startsWith('Listen to the audio file'));
    const id = media ? fs.readFileSync(media.match(/audio file (.*?) with/u)[1])[0] : null;
    this.once('exit', (code, signal) => process.send({fixture:'exit', pid:this.pid, signal, argv:this.spawnargs}));
    this.once('spawn', () => process.send({fixture:'spawn', pid:this.pid, argv:this.spawnargs}));
    if (id) {
      this.once('spawn', () => process.send({fixture:'stt', id}));
      this.once('exit', () => process.send({fixture:'stt-done', id}));
    }
    if (this.stdin && this.spawnargs.includes('--input-format')) {
      const write = this.stdin.write;
      this.stdin.write = (frame, ...rest) => {
        process.send({fixture:'prompt', pid:this.pid, frame:String(frame)});
        return write.call(this.stdin, frame, ...rest);
      };
    }
  }
  return result;
};
globalThis.fetch = async (url, opts) => {
  if (String(url) !== 'https://api.groq.com/openai/v1/audio/transcriptions') throw Error('Unexpected fixture network call');
  const id = new Uint8Array(await opts.body.get('file').arrayBuffer())[0];
  process.send({fixture:'stt', id});
  await delay(id === 1 ? ${overlap ? 1800 : 25} : 900);
  process.send({fixture:'stt-done', id});
  return Response.json({text:id === 1 ? 'First request' : 'Second request'});
};
`);
  const child = spawn(process.execPath, ['--import', preload, botPath], {
    cwd: dir,
    env: { HOME: dir, PATH: process.env.PATH, AGY_WORKER_MODE: '1', OWNER_ID: String(owner.id),
      ...(admin ? { AGY_ADMIN_MODE: '1', AGY_BOT_DATA_DIR: data, AGY_ADMIN_ENV_FILE: envFile, STT_API_KEY: 'fixture-key' } : {}),
      PROJECTS_DIR: projects, DEFAULT_AGENT: 'claude', CLAUDE_BIN: cli, AGY_BIN: cli, CODEX_BIN: '/nonexistent', ORBIT_LANG: 'en' },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const gone = new Promise((resolve) => child.once('exit', resolve));
  const agentPids = new Set();
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await gone;
    const helperPid = Number(await fs.readFile(helperReady, 'utf8').catch(() => 0));
    if (helperPid) agentPids.add(helperPid);
    for (const pid of agentPids) { try { process.kill(pid, 'SIGKILL'); } catch {} }
    await fs.rm(dir, { recursive: true, force: true });
  });
  let diagnostics = '';
  for (const stream of [child.stderr, child.stdout]) stream.on('data', chunk => { diagnostics += chunk; });
  const events = [];
  let telegramId = 100;
  let interruptTapped = false;
  const held = [];
  const reply = (request, result) => {
    if (child.connected) child.send({ type: 'response', id: request.id, result: { ok: true, result } }, () => {});
  };
  child.on('message', (message) => {
    const event = { ...message, at: performance.now() };
    events.push(event);
    if (message.fixture === 'spawn') agentPids.add(message.pid);
    if (message.fixture === 'exit') agentPids.delete(message.pid);
    if (message.type !== 'request') return;
    if (message.method === 'getFile') {
      const id = Number(message.payload.file_id);
      setTimeout(() => reply(message, { file_path: `${id}.ogg` }), id === 2 ? 600 : 0);
    } else if (message.method === 'downloadFile') {
      const result = Buffer.alloc(1400, Number(message.payload.file_path.split('.')[0])).toString('base64');
      child.send({ type: 'response', id: message.id, result }, () => {});
    } else {
      if (message.method === 'sendMessage') event.messageId = telegramId++;
      const send = () => reply(message, event.messageId ? { message_id: event.messageId, text: message.payload.text } : true);
      const isTurnStatus = message.method === 'sendMessage' && message.payload.reply_markup?.inline_keyboard?.flat().some(b => b.callback_data.startsWith('stopj:'));
      if (holdStatus && interruptTapped && (message.method === 'deleteMessage' || isTurnStatus)) held.push({ event, send });
      else send();
    }
  });
  async function waitFor(fn, label) {
    const until = performance.now() + 7000;
    while (performance.now() < until) {
      const event = events.find(fn);
      if (event) return event;
      if (child.exitCode !== null) break;
      await delay(5);
    }
    assert.fail(`${label}: ${diagnostics}\n${JSON.stringify(events)}`);
  }
  const update = (update) => {
    child.send({ type: 'update', update });
    return performance.now();
  };
  const voice = (id) => update({ message: { from: owner, chat, voice: { file_id: String(id) }, message_id: id, ...(id === 2 ? { caption: 'An extra detail' } : {}) } });
  const callback = (id, data, messageId = telegramId - 1) => update({ callback_query: { id, from: owner, message: { chat, message_id: messageId }, data } });
  const spawned = (prompt) => waitFor(e => e.fixture === 'prompt' && e.frame.includes(prompt), `agent launch: ${prompt}`);
  const ack = (id) => waitFor(e => e.method === 'answerCallbackQuery' && e.payload.callback_query_id === id, `ack ${id}`);
  const prepared = (id) => waitFor(e => e.fixture === 'stt' && e.id === id, `STT ${id}`);
  const recognized = (id) => waitFor(e => e.fixture === 'stt-done' && e.id === id, `STT done ${id}`);
  const timings = (entries) => t.diagnostic(JSON.stringify(Object.fromEntries(entries.map(([name, value]) => [name, Math.round(value)]))));

  voice(1);
  const first = overlap ? await prepared(1) : await spawned('First request');
  if (!overlap) {
    for (let i = 0; i < 400; i++) {
      if (await fs.stat(ready).catch(() => null)) break;
      await delay(5);
    }
    await fs.stat(ready); // ensure the fake CLI is ignoring SIGTERM before tapping
  }
  const secondAt = voice(2);
  const probeAt = callback('probe', 'status');
  const probe = await ack('probe');
  const menu = await waitFor(e => e.method === 'sendMessage' && e.payload.reply_markup?.inline_keyboard?.flat().some(b => b.callback_data.startsWith('steer:')), 'second voice queue menu');
  const buttons = menu.payload.reply_markup.inline_keyboard.flat();
  if (discard) {
    const action = buttons.find(b => b.callback_data.startsWith('unqueue:'));
    await waitFor(e => e.method === 'getFile' && e.payload.file_id === '2', 'second file lookup is pending');
    const tapAt = callback('discard', action.callback_data, menu.messageId);
    assert.ok((await ack('discard')).at - tapAt < 500);
    await waitFor(e => e.method === 'downloadFile' && e.payload.file_path === '2.ogg', 'pending download finishes');
    await delay(150);
    assert.ok(!events.some(e => e.fixture === 'stt' && e.id === 2), 'discarded audio must not reach recognition');
    assert.ok(!events.some(e => e.fixture === 'prompt' && e.frame.includes('Second request')), 'discarded audio must not launch');
    return;
  }
  const steer = buttons.find(b => b.callback_data.startsWith('steer:'));
  if (holdStatus) {
    await recognized(2); // exercise the fast path with the next instruction already prepared
    let saved;
    for (let i = 0; i < 200; i++) {
      const state = JSON.parse(await fs.readFile(path.join(data, 'state.json'), 'utf8'));
      saved = Object.values(state.jobs || {}).flatMap(job => job.queued).find(task => task.telegramVoice?.prepared?.transcript);
      if (saved) break;
      await delay(5);
    }
    assert.equal(saved?.telegramVoice.prepared.transcript, 'Second request', 'persist the prepared voice for restart recovery');
    if (admin) await fs.stat(helperReady); // SIGTERM-resistant helper holds the old CLI's output pipe open
  }
  interruptTapped = true;
  const tapAt = callback('steer', steer.callback_data, menu.messageId);
  const tap = await ack('steer');
  const recognizedSecond = await recognized(2);
  const replacement = await spawned('Second request');
  assert.match(replacement.frame, /Second request.*An extra detail/);
  const oldExit = overlap ? null : await waitFor(e => e.fixture === 'exit' && e.pid === first.pid, 'old CLI exited');
  timings([
    ['callback_during_voice_ms', probe.at - probeAt], ['update_to_menu_ms', menu.at - secondAt],
    ['interrupt_ack_ms', tap.at - tapAt], ...(oldExit ? [['interrupt_to_old_exit_ms', oldExit.at - tapAt]] : []),
    ['interrupt_to_new_spawn_ms', replacement.at - tapAt],
    ['update_to_new_spawn_ms', replacement.at - secondAt],
    ['stt_done_to_new_spawn_ms', replacement.at - recognizedSecond.at],
  ]);
  if (baseline) return;
  if (holdStatus) {
    assert.deepEqual(held.map(item => item.event.method), ['deleteMessage', 'sendMessage'], 'old cleanup and new status still await Telegram');
    interruptTapped = false;
    held.forEach(item => item.send());
    assert.ok(replacement.at - tapAt < 1000, 'prepared voice launches without waiting for either Telegram operation');
  }
  assert.equal(events.filter(e => e.fixture === 'stt' && e.id === 2).length, 1, 'reuse the second transcript');
  assert.ok(probe.at - probeAt < 500, 'callback must not wait on the media download');
  assert.ok(menu.at - secondAt < 500, 'menu must not wait on the media download');
  assert.ok(tap.at - tapAt < 500, 'interrupt ack must not wait for recognition or exit');
  if (oldExit) {
    assert.equal(oldExit.signal, 'SIGKILL');
    assert.ok(oldExit.at - tapAt < 750, 'unresponsive CLI must be killed promptly');
    assert.ok(replacement.at >= oldExit.at, 'do not write to the same conversation from two processes');
    const launch = await waitFor(e => e.fixture === 'spawn' && e.pid === replacement.pid, 'replacement spawn');
    assert.equal(launch.argv[launch.argv.indexOf('--resume') + 1], 'fixture-session', 'resume the same conversation');
  } else {
    assert.ok((await prepared(2)).at < (await recognized(1)).at, 'recognition must overlap');
    await delay(75);
    assert.ok(!events.some(e => e.fixture === 'prompt' && e.frame.includes('First request')), 'cancelled startup must never launch');
  }
}

test('Telegram worker: busy voice menu, callback, and interrupt latency', { timeout: 12_000 }, t => replay(t));
test('Telegram worker: interrupt replaces voice still in recognition', { timeout: 12_000, skip: baseline }, t => replay(t, { overlap: true }));
test('Telegram worker: old status deletion and new status delivery cannot delay handoff', { timeout: 12_000, skip: baseline }, t => replay(t, { holdStatus: true }));

test('Telegram worker: discarding during media download prevents speech recognition', { timeout: 12_000, skip: baseline }, t => replay(t, { discard: true }));
