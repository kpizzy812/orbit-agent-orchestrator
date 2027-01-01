import vm from 'node:vm';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStt } from '../src/voice/voice-stt.mjs';
import { createVoiceKeyStore } from '../src/voice/voice-keys.mjs';
import { t as translate } from '../src/i18n.mjs';
import { transcribeTelegramVoice } from '../src/voice/voice-telegram.mjs';
import { voiceTranscriptPrefix } from '../src/bot/telegram-format.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgvoice-'));
const file = (name, size = 2400) => { const f = path.join(dir, name); fs.writeFileSync(f, Buffer.alloc(size)); return f; };
const ok = (body) => async () => ({ ok: true, json: async () => body });

test('OGG/Opus voice is transcribed through the configured STT', async () => {
  let seen;
  const stt = createStt(' fake ', async (url, o) => { assert.equal(o.headers.authorization, 'Bearer fake'); seen = o.body.get('file'); return ok({ text: 'Hello world', duration: 3 })(); });
  assert.deepEqual(await transcribeTelegramVoice(file('a.ogg'), stt), { text: 'Hello world' });
  assert.equal(seen.type, 'audio/ogg');
});

test('missing key, unsupported type, empty answer and HTTP failure give a reason', async () => {
  const f = file('b.ogg');
  assert.match((await transcribeTelegramVoice(f, createStt(null))).error, /disabled/);
  assert.deepEqual(await transcribeTelegramVoice(file('c.mp3'), createStt('k')), { text: null, error: null });
  assert.match((await transcribeTelegramVoice(f, createStt('k', ok({ text: '  ', duration: 2 })))).error, /not recognized/);
  assert.match((await transcribeTelegramVoice(f, createStt('k', async () => { throw new Error('timeout'); }))).error, /Could not recognize/);
});

test('size and text limits are reported, not truncated', async () => {
  const long = await transcribeTelegramVoice(file('e.ogg'), createStt('k', ok({ text: 'words '.repeat(900), duration: 9 })));
  assert.equal(long.final, true); assert.match(long.error, /4000/);
  const edge = await transcribeTelegramVoice(file('f.ogg', 512000), createStt('k', ok({ text: 'words '.repeat(660), duration: 9 })));
  assert.ok(edge.text && !edge.final);
});

test('call path still truncates silently-bounded as before', async () => {
  const r = await createStt('k', ok({ text: 'words '.repeat(900), duration: 9 }))({ headers: { 'content-type': 'audio/ogg' }, async *[Symbol.asyncIterator]() { yield Buffer.alloc(2400); } });
  assert.equal(r.text.length, 4000);
});

// Run the actual handler, topic transfer and voice preparation without booting the bot.
const source = fs.readFileSync(new URL('../src/bot/bot.mjs', import.meta.url), 'utf8');
function block(start, end) {
  const i = source.indexOf(start), j = source.indexOf(end, i);
  assert.ok(i >= 0 && j > i, start);
  return source.slice(i, j);
}
const worker = new vm.Script(`(async () => {
  ${block('async function downloadTelegramFile', 'function recordUsage')}
  ${block('async function recognizeTelegramAudio', 'function telegramAudioPrompt')}
  ${block('async function sendOwnAudio', '// A single photo')}
  await sendOwnAudio(ctx, msg, { isForumChat });
  { const task = queue.shift();
  ${block('await enqueueTask(newCtx, {', '});')}}); }
  const moved = queue.shift();
  const { caption } = moved;
  let task = moved, prompt = moved.prompt, audioPath = null;
  ${block('let transcriptPrefix =', '  if (ownsCwd)')}
  return { prompt, audioPath: (await prepareTelegramVoice(moved, { agent })).audioPath };
})()`);

for (const [label, admin, sender, key, allowed] of [
  ['admin owner', true, 42, 'fake', true],
  ['ordinary worker', false, 42, 'fake', false],
  ['wrong sender', true, 43, 'fake', false],
  ['string sender', true, '42', 'fake', false],
  ['no key', true, 42, '', false],
]) test(`queued Telegram voice: ${label}`, async () => {
  const queue = [], uploads = [];
  let fallbacks = 0;
  const result = await worker.runInNewContext({
    t: translate, queue, fs, path, Buffer, AbortController, randomBytes, TMP_DIR: dir, cleanupOldTmp() {}, voiceTranscriptPrefix,
    WORKER_MODE: true, ADMIN_MODE: admin, OWNER_ID: 42,
    voiceKeys: createVoiceKeyStore({ filePath: path.join(dir, 'missing', 'voice.env'), env: admin ? { STT_API_KEY: key } : {} }),
    msg: { voice: { file_id: 'id' }, from: { id: sender }, caption: '  details  ' },
    ctx: {}, newCtx: {}, isForumChat: false, agent: { id: 'claude', supportsAudio: false },
    ownsStart: () => true, privacy: { isPrivateAgent: () => false, check: () => ({ ok: true }) },
    projectKey: 'fixture', state: {}, saveState() {},
    tg: async () => ({ file_path: 'voice/file.bin' }),
    gatewayCall: async () => Buffer.alloc(2400).toString('base64'),
    captionOpts: (_, m) => ({ caption: m.caption.trim() }),
    ownerVoiceNote: () => ({}), heardOwner() {}, // the owner's word: test/word-approvals*.test.mjs
    enqueueTask: (_, task) => {
      assert.equal(task.audioPath, undefined);
      assert.equal(task.telegramVoice.ext, '.ogg');
      queue.push(JSON.parse(JSON.stringify(task)));
    },
    transcribeTelegramVoice,
    transcribeVoice: createStt('fake', async (_, opts) => {
      uploads.push(opts.body.get('file').type);
      return ok({ text: 'Hello world', duration: 3 })();
    }),
    transcribeAudioViaFallback: async () => { fallbacks++; return 'fallback'; },
  });
  assert.deepEqual(uploads, allowed ? ['audio/ogg'] : []);
  assert.equal(fallbacks, allowed ? 0 : 1);
  assert.equal(path.extname(result.audioPath), '.ogg');
  assert.equal(result.prompt, `${allowed ? 'Hello world' : 'fallback'}\n\nAddition: details`);
});

test('sealing a project during recognition prevents fallback upload', async () => {
  let permitted = true;
  const recognize = vm.runInNewContext(`(async () => {
    ${block('async function recognizeTelegramAudio', 'const telegramVoicePreparation')}
    return recognizeTelegramAudio({ voiceSenderId: 42 }, 'file.ogg', { allowed });
  })()`, {
    voiceKeys: { get: () => 'fixture' }, OWNER_ID: 42, allowed: () => permitted,
    transcribeVoice: async () => { throw Error('provider failed'); },
    async transcribeTelegramVoice(_file, transcribe) {
      try { await transcribe({}); } catch { permitted = false; }
      return { text: null };
    },
    transcribeAudioViaFallback: () => assert.fail('sealed audio must not go to fallback'),
  });
  assert.equal((await recognize).transcript, null);
});

test('unexpected STT errors stay private', async () => {
  const result = await transcribeTelegramVoice(file('private.ogg'), async () => { throw Error('secret'); });
  assert.doesNotMatch(result.error, /secret/);
});

import { execFileSync } from 'node:child_process';
const longAudio = (name, seconds) => {
  const f = path.join(dir, name);
  // Noise keeps the Opus file large (>500 KB) like a long real recording. Only 20 s are encoded and then repeated without
  // re-encoding: encoding all 16 minutes looked like a hang on a loaded machine.
  const piece = path.join(dir, `piece-${name}`), quiet = { stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 };
  execFileSync('ffmpeg', ['-v', 'error', '-nostdin', '-y', '-f', 'lavfi', '-i', 'anoisesrc=d=20:c=pink:r=48000', '-c:a', 'libopus', '-b:a', '64k', piece], quiet);
  execFileSync('ffmpeg', ['-v', 'error', '-nostdin', '-y', '-stream_loop', '-1', '-i', piece, '-t', String(seconds), '-c', 'copy', f], quiet);
  return f;
};

test('long voice (10 min, >500 KB) is split into chunks and joined', async () => {
  const f = longAudio('long.ogg', 600);
  assert.ok(fs.statSync(f).size > 512000);
  const sizes = [];
  let n = 0;
  const stt = createStt('k', async (_, o) => { sizes.push(o.body.get('file').size); return ok({ text: `part${++n}`, duration: 100 })(); });
  const r = await transcribeTelegramVoice(f, stt);
  assert.equal(r.text, 'part1 part2 part3 part4 part5');
  assert.ok(sizes.every(x => x < 512000));
  assert.deepEqual(fs.readdirSync(os.tmpdir()).filter(x => x.startsWith('tgvoice-split-')), []);
});

test('voice longer than 15 minutes is refused with a reason', async () => {
  const r = await transcribeTelegramVoice(longAudio('huge.ogg', 1000), createStt('k', ok({ text: 'x' })));
  assert.equal(r.final, true); assert.match(r.error, /15 minutes/);
});
