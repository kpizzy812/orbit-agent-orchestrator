// Forwarded voice messages of a private project must not reach a speech service or a transcriber agent.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

const owner = { id: 123 }, chat = { id: 123, type: 'private' };

async function start(t, { granted }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-batch-voice-'));
  const data = path.join(home, '.local/share/agy-bot'), runs = path.join(home, 'runs'), uploads = path.join(home, 'uploads');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(data, { recursive: true });
  for (const project of ['secret', 'open']) fs.mkdirSync(path.join(home, 'projects', project), { recursive: true });
  fs.writeFileSync(path.join(data, 'voice.env'), `STT_API_KEY=gsk_${'a1'.repeat(26)}\n`, { mode: 0o600 });
  fs.writeFileSync(path.join(data, 'state.json'), JSON.stringify({ onboarding: { step: 'done' }, currentProject: 'secret', currentAgent: 'agy',
    privacy: { projects: { secret: { granted } } }, orchestra: { enabled: false, autoOff: true } }));
  const cli = path.join(home, 'agy.mjs');
  fs.writeFileSync(cli, `#!${process.execPath}
import fs from 'node:fs';
const argv = process.argv.slice(2);
if (argv[0] === 'models') process.exit(0);
const prompt = argv[argv.indexOf('-p') + 1] || '';
fs.appendFileSync(${JSON.stringify(runs)}, JSON.stringify(prompt) + '\\n');
console.log(JSON.stringify({ event: 'result', result: { response: 'accepted', status: 'SUCCESS' } }));
`, { mode: 0o700 });
  const preload = path.join(home, 'mock.mjs');
  fs.writeFileSync(preload, `import fs from 'node:fs';
globalThis.fetch = async (url) => {
  fs.appendFileSync(${JSON.stringify(uploads)}, String(url) + '\\n');
  return Response.json({ text: 'spoken words', duration: 3 });
};`);
  const child = spawn(process.execPath, ['--import', preload, path.resolve('src/bot/bot.mjs')], {
    cwd: home, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    env: { HOME: home, PATH: '/usr/bin:/bin', OWNER_ID: '123', AGY_WORKER_MODE: '1', PROJECTS_DIR: path.join(home, 'projects'),
      DEFAULT_AGENT: 'agy', AGY_BIN: cli, CLAUDE_BIN: '/nonexistent', CODEX_BIN: '/nonexistent', GEMINI_BIN: '/nonexistent', ORBIT_LANG: 'en' },
  });
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) { const gone = new Promise(r => child.once('exit', r)); child.kill('SIGKILL'); await gone; } });
  let errors = '', id = 1;
  child.stderr.on('data', d => { errors += d; });
  const sent = [];
  child.on('message', request => {
    if (request.type !== 'request') return;
    sent.push(request);
    if (request.method === 'downloadFile') return child.send({ type: 'response', id: request.id, result: Buffer.alloc(2400, 1).toString('base64') });
    child.send({ type: 'response', id: request.id, result: { ok: true, result: request.method === 'getFile' ? { file_path: 'voice/a.oga' } : { message_id: 500 + sent.length } } });
  });
  const read = file => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');
  return {
    message: extra => child.send({ type: 'update', update: { message: { message_id: id++, chat, from: owner, ...extra } } }),
    click: data => child.send({ type: 'update', update: { callback_query: { id: `c${id++}`, from: owner, data, message: { message_id: 90, chat } } } }),
    forwardVoice() { this.message({ forward_origin: { type: 'user', sender_user: { first_name: 'Sam' } }, voice: { file_id: 'v1', duration: 3 } }); },
    said: pattern => sent.some(r => pattern.test(r.payload?.text || '')),
    runs: () => read(runs),
    uploads: () => read(uploads),
    async until(label, probe) {
      for (const end = Date.now() + 30_000; Date.now() < end; await delay(50)) if (probe()) return;
      throw Error(`Timeout: ${label}\n${errors.slice(-1500)}\n${JSON.stringify(sent.map(r => r.payload?.text)).slice(-1500)}`);
    },
  };
}

test('a private project without a grant: forwarded voice is uploaded nowhere', async t => {
  const bot = await start(t, { granted: false });
  bot.forwardVoice();
  bot.message({ text: 'What did they say?' });
  await bot.until('owner is told', () => bot.said(/Voice is off for private work/));
  await delay(500);
  assert.equal(bot.uploads(), '', 'no speech service');
  assert.equal(bot.runs(), '', 'neither a transcriber agent nor a cloud agent ran');
});

test('audio collected in a private project stays sealed after switching to a public one', async t => {
  const bot = await start(t, { granted: false });
  bot.message({ text: '/batch' });
  bot.forwardVoice();
  bot.message({ text: '/menu' }); // handled after the voice message: its answer means the voice is in the batch
  await bot.until('voice is collected', () => bot.said(/Status:/));
  bot.click('select:open');
  await bot.until('switched', () => bot.said(/open/));
  bot.message({ text: '/go' });
  await bot.until('batch reaches the agent', () => bot.runs().includes('Sam'));
  assert.equal(bot.uploads(), '');
  assert.match(bot.runs(), /not transcribed: speech recognition is off for private work/);
  assert.doesNotMatch(bot.runs(), /verbatim transcript|listen to it/);
});

test('with the owner\'s grant the forwarded voice is recognized as before', async t => {
  const bot = await start(t, { granted: true });
  bot.forwardVoice();
  bot.message({ text: 'What did they say?' });
  await bot.until('transcript reaches the agent', () => bot.runs().includes('transcript: spoken words'));
  assert.match(bot.uploads(), /api\.groq\.com/);
});
