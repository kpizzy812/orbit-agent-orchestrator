// The real bot process of a new user who has only Claude: a voice message without any recognizer, setup in the chat,
// then the same voice message again.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

const KEY = `gsk_${'a1'.repeat(26)}`;
const owner = { id: 123, language_code: 'en' }, chat = { id: 123, type: 'private' };

test('no recognizer -> notice -> key pasted in the chat -> voice reaches the agent as text, also after a restart', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-voice-e2e-'));
  const data = path.join(home, '.local/share/agy-bot'), runs = path.join(home, 'runs');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(data, { recursive: true });
  fs.mkdirSync(path.join(home, 'projects/demo'), { recursive: true });
  fs.writeFileSync(path.join(data, 'state.json'), JSON.stringify({ onboarding: { step: 'done' }, currentProject: 'demo', currentAgent: 'claude', orchestra: { enabled: false, autoOff: true } }));
  const cli = path.join(home, 'claude.mjs');
  fs.writeFileSync(cli, `#!${process.execPath}
import fs from 'node:fs';
if (process.argv.includes('--version')) process.exit(0);
const live = process.argv.includes('--input-format');
const input = live ? await new Promise(resolve => process.stdin.once('data', d => { process.stdin.pause(); resolve(String(d)); })) : process.argv.join(' ');
fs.appendFileSync(${JSON.stringify(runs)}, input + JSON.stringify(process.env) + '\\n');
console.log(JSON.stringify({ type: 'result', result: 'agent answer' }));
process.exit(0);
`, { mode: 0o700 });
  const preload = path.join(home, 'mock.mjs');
  fs.writeFileSync(preload, `globalThis.fetch = async (url, o) => {
  if (String(url) !== 'https://api.groq.com/openai/v1/audio/transcriptions') throw Error('unexpected ' + url);
  if (o.headers.authorization !== ${JSON.stringify(`Bearer ${KEY}`)}) return new Response('', { status: 401 });
  return Response.json({ text: 'Spoken request', duration: 3 });
};`);

  async function start() {
    const child = spawn(process.execPath, ['--import', preload, path.resolve('src/bot/bot.mjs')], {
      cwd: home, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: { HOME: home, PATH: '/usr/bin:/bin', OWNER_ID: '123', AGY_WORKER_MODE: '1', PROJECTS_DIR: path.join(home, 'projects'), DEFAULT_AGENT: 'claude',
        CLAUDE_BIN: cli, AGY_BIN: '/nonexistent', GEMINI_BIN: '/nonexistent', CODEX_BIN: '/nonexistent', ORBIT_LANG: 'en' },
    });
    const bot = { child, sent: [], output: '' };
    for (const stream of [child.stdout, child.stderr]) stream.on('data', d => { bot.output += d; });
    let messageId = 1000;
    child.on('message', request => {
      if (request.type !== 'request') return;
      bot.sent.push(request);
      if (request.method === 'downloadFile') return child.send({ type: 'response', id: request.id, result: Buffer.alloc(2400, 1).toString('base64') });
      child.send({ type: 'response', id: request.id, result: { ok: true, result: request.method === 'getFile' ? { file_path: 'voice/a.oga' } : { message_id: messageId++ } } });
    });
    bot.stop = async () => { if (child.exitCode === null && child.signalCode === null) { const gone = new Promise(r => child.once('exit', r)); child.kill('SIGKILL'); await gone; } };
    t.after(bot.stop);
    bot.send = update => child.send({ type: 'update', update });
    bot.wait = async (label, probe) => {
      for (const end = Date.now() + 40_000; Date.now() < end; await delay(50)) { const found = probe(); if (found) return found; }
      throw Error(`Timeout: ${label}\n${bot.output.slice(-1500)}\n${JSON.stringify(bot.sent.map(r => [r.method, r.payload?.text])).slice(-1500)}`);
    };
    bot.text = pattern => bot.wait(String(pattern), () => bot.sent.find(r => pattern.test(r.payload?.text || '')));
    return bot;
  }
  let id = 1;
  const voice = () => ({ message: { message_id: id++, chat, from: owner, voice: { file_id: 'v1', duration: 3 } } });
  const runLog = () => (fs.existsSync(runs) ? fs.readFileSync(runs, 'utf8') : '');

  const bot = await start();
  bot.send({ message: { message_id: id++, chat, from: owner, text: '/voice' } });
  const panel = await bot.text(/Voice reply in this chat/);
  assert.ok(panel.payload.reply_markup.inline_keyboard.flat().some(b => b.callback_data === 'settings:voice'), 'no engine yet: the panel leads to setup');

  bot.send(voice());
  const notice = await bot.text(/speech recognition is not set up yet/);
  assert.match(notice.payload.text, /console\.groq\.com\/keys/);
  const button = notice.payload.reply_markup.inline_keyboard.flat().find(b => b.callback_data);
  assert.equal(runLog(), '', 'the agent is not started with audio it cannot hear');

  bot.send({ callback_query: { id: 'c1', from: owner, data: button.callback_data, message: { message_id: 50, chat } } });
  await bot.text(/Create API Key/);
  const keyMessage = id++;
  bot.send({ message: { message_id: keyMessage, chat, from: owner, text: KEY } });
  await bot.text(/The key works/);
  assert.ok(bot.sent.some(r => r.method === 'deleteMessage' && r.payload.message_id === keyMessage));
  const file = path.join(data, 'voice.env');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);

  bot.send(voice());
  await bot.wait('agent run', () => runLog().includes('Spoken request'));
  await bot.stop();
  for (const place of [runLog(), bot.output, JSON.stringify(bot.sent), fs.readFileSync(path.join(data, 'state.json'), 'utf8')]) assert.ok(!place.includes(KEY));

  fs.rmSync(runs);
  const restarted = await start();
  restarted.send(voice());
  await restarted.wait('agent run after restart', () => runLog().includes('Spoken request'));
});
