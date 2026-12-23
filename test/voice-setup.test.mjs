import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createVoiceKeyStore, checkFish, checkSttKey, extractVoiceValue, hasKeyLikeText } from '../src/voice/voice-keys.mjs';
import { createVoiceSetup, GROQ_KEYS_URL } from '../src/voice/voice-setup.mjs';
import { voiceHelpNote } from '../src/voice/voice-help.mjs';
import { createStt } from '../src/voice/voice-stt.mjs';
import { createFishTts } from '../src/voice/fish-tts.mjs';
import { transcribeTelegramVoice } from '../src/voice/voice-telegram.mjs';
import { createSecretInput } from '../src/private/secret-input.mjs';

const GROQ = `gsk_${'a1'.repeat(26)}`, GROQ_2 = `gsk_${'b2'.repeat(26)}`, FISH = 'c3'.repeat(16), VOICE = 'd4'.repeat(16);
const mp3 = () => new Response(Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x64]), Buffer.alloc(2000)]), { headers: { 'content-type': 'audio/mpeg' } });
const status = (code) => async () => new Response('secret provider text', { status: code });

function harness(t, { env = {}, fetcher = async (url) => (url.includes('fish') ? mp3() : Response.json({ text: '' })), isTrusted = false, state = { secretInput: null }, dir } = {}) {
  dir ||= fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-voice-setup-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'data', 'voice.env');
  const store = createVoiceKeyStore({ filePath, env });
  const h = { dir, filePath, store, state, applied: 0, deleted: [], notices: [], logs: [], requests: [], clock: 1_000_000, failDelete: false };
  const voice = createVoiceSetup({ store, env, apply: () => { h.applied++; }, fetcher: (...args) => { h.requests.push(args); return fetcher(...args); } });
  h.voice = voice;
  h.input = createSecretInput({
    state, voice, ownerId: 123, isTrusted, now: () => h.clock, setTimer: () => 0, clearTimer: () => {},
    store: { status: () => ({ readable: true, vast: false, hf: false }) },
    deleteMessage: async (chatId, id) => { if (h.failDelete) throw Error('no'); h.deleted.push(id); },
    notify: async (chatId, threadId, text, extra) => { h.notices.push({ threadId, text, extra }); },
    log: entry => h.logs.push(entry),
  });
  return h;
}
const chat = { id: 123, type: 'private' }, from = { id: 123 }, ctx = { chat, from, threadId: 0 };
let id = 0;
const msg = (text, extra = {}) => ({ message_id: ++id, chat, from, text, ...extra });
const leaks = (h, ...keys) => keys.filter(key => JSON.stringify([h.notices, h.logs, h.state]).includes(key));

test('only key-like messages are treated as keys, and the bare value is extracted', () => {
  for (const text of ['how do I get it?', '/menu', 'look at orbit-voice-setup-branch-name', 'x'.repeat(30)]) assert.equal(hasKeyLikeText(text), false, text);
  assert.equal(extractVoiceValue('STT_API_KEY', ` ${GROQ}\n`), GROQ);
  assert.equal(extractVoiceValue('STT_API_KEY', `my key: ${GROQ}`), GROQ);
  assert.equal(extractVoiceValue('STT_API_KEY', `${GROQ} ${GROQ_2}`), null);
  assert.equal(extractVoiceValue('FISH_VOICE_ID', `https://fish.audio/m/${VOICE}/`), VOICE);
  assert.equal(extractVoiceValue('BOT_TOKEN', GROQ), null);
});

test('the store keeps keys in a 0600 file, wins over the environment and survives a new process', t => {
  const h = harness(t, { env: { STT_API_KEY: ' from-env ' } });
  assert.equal(h.store.get('STT_API_KEY'), 'from-env');
  assert.equal(h.store.status().stt, 'env');
  h.store.set('STT_API_KEY', GROQ);
  assert.equal(fs.statSync(h.filePath).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(path.dirname(h.filePath)), ['voice.env']);
  // A recreated container is a new process over the same data volume, without the old environment.
  const again = createVoiceKeyStore({ filePath: h.filePath });
  assert.equal(again.get('STT_API_KEY'), GROQ);
  assert.ok(!JSON.stringify(again.status()).includes(GROQ));
  h.store.clear('STT_API_KEY');
  assert.equal(h.store.get('STT_API_KEY'), 'from-env');
  assert.throws(() => h.store.set('STT_API_KEY', 'a\nBOT_TOKEN=x'), /invalid_format/);
  assert.throws(() => h.store.set('BOT_TOKEN', GROQ), /unknown_key/);
});

test('a symlinked key file is refused', t => {
  const h = harness(t);
  fs.mkdirSync(path.dirname(h.filePath), { recursive: true });
  fs.writeFileSync(path.join(h.dir, 'victim'), 'keep');
  fs.symlinkSync(path.join(h.dir, 'victim'), h.filePath);
  assert.throws(() => h.store.set('STT_API_KEY', GROQ), /storage error/);
  assert.equal(fs.readFileSync(path.join(h.dir, 'victim'), 'utf8'), 'keep');
});

test('provider answers become clear reasons', async () => {
  assert.deepEqual(await checkSttKey(GROQ, { fetcher: async (url, o) => {
    assert.equal(o.headers.authorization, `Bearer ${GROQ}`);
    assert.equal(o.body.get('file').size, 32044);
    return Response.json({ text: '' });
  } }), { ok: true });
  assert.equal((await checkSttKey(GROQ, { fetcher: status(429) })).ok, true);
  for (const [code, name] of [[401, 'rejected'], [403, 'forbidden'], [404, 'no_model'], [500, 'network']]) {
    assert.deepEqual(await checkSttKey(GROQ, { fetcher: status(code) }), { ok: false, code: name });
  }
  assert.deepEqual(await checkSttKey(GROQ, { fetcher: async () => { throw Error(GROQ); } }), { ok: false, code: 'network' });
  assert.deepEqual(await checkFish({ key: FISH, fetcher: async () => mp3() }), { ok: true });
  for (const [code, name] of [[401, 'rejected'], [402, 'no_funds'], [400, 'bad_request']]) {
    assert.deepEqual(await checkFish({ key: FISH, voiceId: VOICE, fetcher: status(code) }), { ok: false, code: name });
  }
});

test('Fish speaks with the default voice only when the owner saved the key in the bot', async () => {
  assert.equal(createFishTts({ key: FISH }), null);
  assert.equal(createFishTts({ key: FISH, voiceId: 'broken', defaultVoice: true }), null);
  let body;
  await createFishTts({ key: FISH, defaultVoice: true, fetcher: async (_, o) => { body = JSON.parse(o.body); return mp3(); } })('Hello', 1, 'mp3');
  assert.ok(!('reference_id' in body));
});

test('paste flow: deletes, checks, saves and applies without administrator rights or leaks', async t => {
  const h = harness(t);
  const armed = await h.input.act(ctx, 'settings:voice:set:stt');
  assert.match(armed.payload.text, /console\.groq\.com\/keys/);
  assert.equal(await h.input.interceptMessage(msg('where is the button?')), false, 'ordinary chat goes on');
  assert.equal(await h.input.interceptMessage(msg('/menu')), false);
  assert.equal(await h.input.interceptMessage(msg(GROQ)), true);
  assert.deepEqual(h.deleted, [id]);
  assert.equal(h.store.get('STT_API_KEY'), GROQ);
  assert.equal(h.applied, 1);
  assert.match(h.notices.at(-1).text, /The key works/);
  assert.equal(h.state.secretInput, null);
  assert.deepEqual(leaks(h, GROQ), []);
});

test('a refused key is not saved and the old one stays', async t => {
  const h = harness(t, { fetcher: status(401) });
  h.store.set('STT_API_KEY', GROQ);
  h.input.arm('stt', ctx);
  assert.equal(await h.input.interceptMessage(msg(GROQ_2)), true);
  assert.equal(h.store.get('STT_API_KEY'), GROQ);
  assert.equal(h.applied, 0);
  assert.match(h.notices.at(-1).text, /Groq did not accept this key.*Nothing was saved/);
  assert.deepEqual(leaks(h, GROQ, GROQ_2, 'secret provider text'), []);
});

test('a key that could not be deleted from the chat is neither checked nor saved', async t => {
  const h = harness(t);
  h.failDelete = true;
  h.input.arm('stt', ctx);
  await h.input.interceptMessage(msg(GROQ));
  assert.equal(h.store.get('STT_API_KEY'), '');
  assert.equal(h.requests.length, 0);
  assert.match(h.notices.at(-1).text, /could not delete/i);
});

test('a lone Groq key without a tap is caught while recognition is off, then left alone', async t => {
  const h = harness(t);
  assert.equal(await h.input.interceptMessage(msg(GROQ)), true);
  assert.equal(h.store.get('STT_API_KEY'), GROQ);
  assert.equal(await h.input.interceptMessage(msg(GROQ_2)), false, 'configured: the owner may mean a project key');
  assert.equal(await h.input.interceptMessage(msg(GROQ_2, { chat: { id: -5, type: 'supergroup' } })), false);
});

test('late and post-restart keys are deleted, not saved and not passed on', async t => {
  const h = harness(t);
  h.input.arm('stt', ctx);
  h.clock += h.voice.timeoutMs + 1;
  assert.equal(await h.input.interceptMessage(msg(GROQ)), true);
  assert.equal(h.store.get('STT_API_KEY'), '');
  h.input.arm('fish', ctx);
  const next = harness(t, { state: h.state });
  next.input.onBoot();
  assert.match(next.notices.at(-1).text, /restarted while waiting for: Fish Audio key/);
  assert.equal(await next.input.interceptMessage(msg('hello again')), false);
  assert.equal(await next.input.interceptMessage(msg(FISH)), true);
  assert.equal(next.store.get('FISH_API_KEY'), '');
});

test('a topic of the private chat works on its own; groups cannot take keys', async t => {
  const h = harness(t);
  await h.input.act({ ...ctx, threadId: 77 }, 'settings:voice:set:stt');
  assert.equal(await h.input.interceptMessage(msg(GROQ, { is_topic_message: true, message_thread_id: 78 })), false);
  assert.equal(await h.input.interceptMessage(msg(GROQ, { is_topic_message: true, message_thread_id: 77 })), true);
  assert.equal(h.notices.at(-1).threadId, 77);
  const group = { chat: { id: -5, type: 'supergroup' }, from, threadId: 0 };
  assert.equal((await h.input.act(group, 'settings:voice:set:stt')).payload, undefined);
  assert.equal(h.state.secretInput, null);
});

test('without administrator rights the server keys stay out of reach', async t => {
  const h = harness(t);
  assert.deepEqual(h.input.settingsMenu(ctx).reply_markup.inline_keyboard.flat().map(b => b.callback_data), ['settings:voice', 'menu']);
  assert.match((await h.input.act(ctx, 'settings:keys:set:vast')).toast, /administrator only/);
  assert.equal(h.input.arm('vast', ctx).ok, false);
  assert.equal(h.state.secretInput, null);
});

test('Fish: key, then a voice by link, then removal drops both', async t => {
  const h = harness(t);
  h.input.arm('fish', ctx);
  await h.input.interceptMessage(msg(FISH));
  h.input.arm('id', ctx);
  await h.input.interceptMessage(msg(`https://fish.audio/m/${VOICE}`));
  assert.equal(JSON.parse(h.requests.at(-1)[1].body).reference_id, VOICE);
  assert.deepEqual(h.store.status(), { readable: true, errorCode: '', stt: '', fish: 'bot', voice: 'bot' });
  await h.input.act(ctx, 'settings:voice:del:fish');
  assert.equal(fs.readFileSync(h.filePath, 'utf8'), '');
  assert.equal(h.applied, 3);
});

test('the notice names the key, links to it and opens setup', t => {
  const { voice } = harness(t);
  const own = voice.notice({ privateChat: true });
  assert.ok(own.text.includes(GROQ_KEYS_URL));
  assert.deepEqual(own.reply_markup.inline_keyboard.flat().map(b => b.url || b.callback_data), [GROQ_KEYS_URL, 'settings:voice:set:stt']);
  const group = voice.notice({ privateChat: false, chatUrl: 'https://example.org/bot' });
  assert.equal(group.reply_markup.inline_keyboard.flat().at(-1).url, 'https://example.org/bot');
  assert.match(group.text, /private chat with the bot/);
  assert.match(voice.notice({ privateChat: true, rejected: true }).text, /rejected the saved key/);
});

test('a key saved later is used by the running recognizer; a revoked one is reported', async t => {
  const h = harness(t), file = path.join(h.dir, 'v.ogg');
  fs.writeFileSync(file, Buffer.alloc(2400));
  let code = 200;
  const stt = createStt(() => h.store.get('STT_API_KEY'), async () => (code === 200 ? Response.json({ text: 'Hello world', duration: 3 }) : new Response('', { status: code })));
  assert.match((await transcribeTelegramVoice(file, stt)).error, /disabled/);
  h.store.set('STT_API_KEY', GROQ);
  assert.equal((await transcribeTelegramVoice(file, stt)).text, 'Hello world');
  code = 401;
  assert.equal((await transcribeTelegramVoice(file, stt)).rejected, true);
});

test('agents get a hint only when voice is mentioned and not fully set up', () => {
  const off = { stt: '', fish: '' };
  assert.match(voiceHelpNote('Why do voice messages not work?', off), /\/settings → Voice.*Never ask for keys.*voice-setup\.md/s);
  assert.equal(voiceHelpNote('Fix the login form', off), '');
  assert.equal(voiceHelpNote('voice', { stt: 'bot', fish: 'env' }), '');
});

test('Docker keeps the key file on the data volume and ships ffmpeg and the agent help', () => {
  const read = file => fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  assert.match(read('docker-compose.yml'), /- \.\/data:\/opt\/orbit\/data$/m);
  assert.match(read('deploy/Dockerfile'), /ffmpeg/);
  assert.match(read('deploy/Dockerfile'), /docs\/voice-setup\.md/);
  assert.match(read('deploy/Dockerfile.dockerignore'), /^!docs\/voice-setup\.md$/m);
  assert.match(read('src/bot/bot.mjs'), /filePath: path\.join\(DATA_DIR, 'voice\.env'\)/);
});
