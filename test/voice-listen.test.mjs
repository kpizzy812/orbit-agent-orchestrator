import test from 'node:test';
import assert from 'node:assert/strict';
import { createCopyStore } from '../src/bot/reply-copy.mjs';
import { createListen, chunkSpeech, listenText } from '../src/voice/listen.mjs';
import { deliverArtifacts, artifactScope, artifactTracker, isOggOpus } from '../src/bot/agent-artifacts.mjs';
import { authorizeWorkerRequest } from '../src/gateway/gateway-policy.mjs';
import { t } from '../src/i18n.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.ORBIT_LANG = 'en';

const fakeEncode = { toPcm: async (audio) => Buffer.alloc(9600, audio[0] || 1), pcmToOpus: async (pcm) => Buffer.concat([Buffer.from('OggS'), Buffer.from([pcm.length % 251])]) };
const fishOk = (calls) => async (text, rate, format, timeout, voice) => { calls.push({ text, format, voice }); return Buffer.from([7, 7, 7]); };

test('Listen button sits next to Copy only when listening is available', () => {
  const off = createCopyStore().withCopy(undefined, 'hello');
  assert.equal(off.inline_keyboard[0].length, 1);
  const on = createCopyStore({ listen: () => true }).withCopy(undefined, 'hello');
  assert.deepEqual(on.inline_keyboard[0].map(b => b.text), ['📋 Copy', '🔊 Listen']);
  const store = createCopyStore({ listen: true });
  const long = 'x'.repeat(300);
  const row = store.withCopy({ inline_keyboard: [[{ text: 'Stop', callback_data: 'stop' }]] }, long).inline_keyboard;
  assert.equal(row.length, 2);
  const listen = row[1][1];
  assert.match(listen.callback_data, /^ls:/);
  assert.ok(listen.callback_data.length <= 64);
  assert.equal(store.get(listen.callback_data), long);
  assert.equal(createCopyStore({ listen: true }).listenButton('   '), null);
});

test('Listen button label is localized', () => {
  assert.equal(t('🔊 Listen', undefined, { ORBIT_LANG: 'ru' }), '🔊 \u041f\u043e\u0441\u043b\u0443\u0448\u0430\u0442\u044c');
});

test('speech text drops code and links; long text is cut at a sentence end', () => {
  const { text } = listenText('Hello **world**. See https://example.com/x\n```js\nsecret()\n```\nDone.');
  assert.ok(!/secret|https|\*/.test(text));
  assert.match(text, /Hello world\./);
  const long = 'Sentence number one is here. '.repeat(400);
  const cut = listenText(long, 1000);
  assert.equal(cut.truncated, true);
  assert.ok(cut.text.length <= 1000 && cut.text.endsWith('.'));
});

test('chunks stay within the limit and keep every word', () => {
  const text = 'One short sentence. '.repeat(120) + 'w'.repeat(2000);
  const chunks = chunkSpeech(text.trim(), 300);
  assert.ok(chunks.every(c => c.length <= 300));
  assert.equal(chunks.join(' ').replace(/\s+/g, '').length, text.replace(/\s+/g, '').length);
});

test('a reply is voiced once; a second tap hits the cache and a different voice does not', async () => {
  const calls = [];
  const logs = [];
  const svc = createListen({ fish: fishOk(calls), encode: fakeEncode, log: e => logs.push(e) });
  const a = await svc.voiceNote('Hello there. How are you?', 'fish');
  assert.equal(a.cached, undefined);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].format, 'mp3');
  assert.equal(a.provider, 'fish');
  const b = await svc.voiceNote('Hello there. How are you?', 'fish');
  assert.equal(b.cached, true);
  assert.equal(calls.length, 1);
  assert.equal(b.audio, a.audio);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].event, 'voice.listen');
  assert.ok(logs[0].totalMs >= 0 && logs[0].chunks === 1);
  await assert.rejects(svc.voiceNote('Hello there. How are you?', 'dmitri'), { status: 503 });
});

test('simultaneous taps on one reply share one render', async () => {
  const calls = [];
  const svc = createListen({ fish: fishOk(calls), encode: fakeEncode });
  const [a, b] = await Promise.all([svc.voiceNote('Same text.', 'fish'), svc.voiceNote('Same text.', 'fish')]);
  assert.equal(a, b);
  assert.equal(calls.length, 1);
});

test('long replies are spoken in chunks and joined into one voice note', async () => {
  const calls = [];
  const svc = createListen({ fish: fishOk(calls), encode: fakeEncode });
  const note = await svc.voiceNote('A fairly long sentence about nothing in particular. '.repeat(60), 'fish');
  assert.ok(calls.length > 2);
  assert.ok(calls.every(c => c.text.length <= 800));
  assert.ok(note.seconds >= 1);
});

test('Fish failure falls back to the local voice; nothing available is a 503', async () => {
  const piper = { speak: async () => Buffer.from([9]) };
  const svc = createListen({ fish: async () => { throw Error('down'); }, piper, encode: fakeEncode });
  assert.equal((await svc.voiceNote('Fallback please.', 'fish')).provider, 'piper');
  const none = createListen({ encode: fakeEncode });
  assert.equal(none.available('fish'), false);
  await assert.rejects(none.voiceNote('x y z.', 'fish'), { status: 503 });
});

test('silent or code-only text is refused and too many parallel renders get 429', async () => {
  const svc = createListen({ fish: async () => { await new Promise(r => setTimeout(r, 30)); return Buffer.from([1]); }, encode: fakeEncode, maxPending: 2 });
  await assert.rejects(svc.voiceNote('```\ncode only\n```', 'fish'), { status: 400 });
  const first = [svc.voiceNote('First one.', 'fish'), svc.voiceNote('Second one.', 'fish')];
  await assert.rejects(svc.voiceNote('Third one.', 'fish'), { status: 429 });
  await Promise.all(first);
});

test('real ffmpeg turns wav into an Ogg/Opus voice note', async (t) => {
  const { toPcm, pcmToOpus } = await import('../src/voice/listen.mjs');
  const wav = Buffer.alloc(44 + 8000);
  wav.write('RIFF'); wav.writeUInt32LE(36 + 8000, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(8000, 40);
  for (let i = 0; i < 4000; i++) wav.writeInt16LE(Math.round(8000 * Math.sin(i / 6)), 44 + i * 2);
  let ogg;
  try { ogg = await pcmToOpus(await toPcm(wav)); } catch { return t.skip('ffmpeg/libopus is not installed'); }
  assert.equal(ogg.toString('latin1', 0, 4), 'OggS');
  assert.ok(isOggOpus(Buffer.concat([ogg, Buffer.alloc(64)])));
});

function artifactFixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-voice-art-')));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const project = path.join(root, 'project');
  fs.mkdirSync(project);
  const scope = artifactScope(project, project, { dataDir: path.join(root, 'data') });
  return { project, scope };
}

test('send_files: Opus .ogg/.opus go as voice, other audio and fake .ogg stay documents', async (t) => {
  const { project, scope } = artifactFixture(t);
  const opus = Buffer.concat([Buffer.from('OggS'), Buffer.alloc(24), Buffer.from('OpusHead'), Buffer.alloc(80)]);
  const vorbis = Buffer.concat([Buffer.from('OggS'), Buffer.alloc(24), Buffer.from('\x01vorbis'), Buffer.alloc(80)]);
  const files = { 'note.ogg': opus, 'note.opus': opus, 'song.ogg': vorbis, 'fake.ogg': Buffer.from('plain text, not audio at all'), 'a.mp3': opus };
  for (const [name, bytes] of Object.entries(files)) fs.writeFileSync(path.join(project, name), bytes);
  const seen = {};
  let id = 0;
  const result = await deliverArtifacts(Object.keys(files).map(n => ({ path: path.join(project, n) })), scope, artifactTracker(), async f => { seen[f.name] = f.voice; return { ok: true, result: { message_id: ++id } }; });
  assert.equal(result.status, 'delivered');
  assert.deepEqual(seen, { 'note.ogg': true, 'note.opus': true, 'song.ogg': false, 'fake.ogg': false, 'a.mp3': false });
});

test('gateway lets a worker send voice messages only to its own chat', () => {
  assert.equal(authorizeWorkerRequest(5, 'sendVoice', { chat_id: 5 }, new Set(), new Set(), new Set()), true);
  assert.equal(authorizeWorkerRequest(5, 'sendVoice', { chat_id: 6 }, new Set(), new Set(), new Set()), false);
  assert.equal(authorizeWorkerRequest(5, 'sendVoice', { chat_id: 5, reply_parameters: { message_id: 1, chat_id: 9 } }, new Set(), new Set(), new Set()), false);
});
