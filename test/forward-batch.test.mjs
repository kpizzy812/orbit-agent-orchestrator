import test from 'node:test';
import assert from 'node:assert/strict';
import { forwardSender, isForwarded, buildBatchPrompt } from '../src/bot/forward-batch.mjs';

test('forwardSender handles modern and legacy forward metadata', () => {
  assert.equal(forwardSender({ forward_origin: { type: 'user', sender_user: { first_name: 'Example', last_name: 'K' } } }), 'Example K');
  assert.equal(forwardSender({ forward_origin: { type: 'hidden_user', sender_user_name: 'Author' } }), 'Author');
  assert.equal(forwardSender({ forward_origin: { type: 'channel', chat: { title: 'News' } } }), 'News');
  assert.equal(forwardSender({ forward_sender_name: 'Old' }), 'Old');
  assert.equal(forwardSender({ forward_date: 1 }), 'an unknown sender');
});

test('isForwarded detects forwards only', () => {
  assert.equal(isForwarded({ forward_origin: { type: 'user' } }), true);
  assert.equal(isForwarded({ text: 'hi' }), false);
});

test('buildBatchPrompt merges forwards into one prompt and separates the user instruction', () => {
  const r = buildBatchPrompt([
    { forwarded: true, sender: 'Example', text: 'a [photo: /tmp/1.jpg]' },
    { forwarded: true, sender: 'Author', text: 'error demo' },
    { forwarded: false, text: 'What is going on here?' },
  ]);
  assert.equal(r.count, 2);
  assert.match(r.prompt, /\[1\] Forwarded from Example/);
  assert.match(r.prompt, /\[2\] Forwarded from Author/);
  assert.match(r.prompt, /The user's request for this batch:\nWhat is going on here\?/);
  assert.match(buildBatchPrompt([{ forwarded: true, sender: 'X', text: '' }]).prompt, /briefly say what is in it/);
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createAudioTranscriber, audioMime } from '../src/voice/audio-transcript.mjs';

test('audioMime maps Telegram voice extensions and rejects unknown ones', () => {
  assert.equal(audioMime('/tmp/x.oga'), 'audio/ogg');
  assert.equal(audioMime('/tmp/x.OGG'), 'audio/ogg');
  assert.equal(audioMime('/tmp/x.mp3'), null);
  assert.equal(audioMime('/tmp/noext'), null);
});

test('audio transcriber prefers STT, then falls back, and never throws', async () => {
  const read = async () => Buffer.from('audio');
  const stt = async (req) => { assert.equal(req.headers['content-type'], 'audio/ogg'); let n = 0; for await (const c of req) n += c.length; assert.equal(n, 5); return { text: ' hello ' }; };
  assert.equal(await createAudioTranscriber({ stt, fallback: async () => 'no', readFile: read })('/t/a.oga'), 'hello');
  const bad = async () => { throw Object.assign(new Error('x'), { status: 413 }); };
  assert.equal(await createAudioTranscriber({ stt: bad, fallback: async () => ' from the agent ', readFile: read })('/t/a.oga'), 'from the agent');
  assert.equal(await createAudioTranscriber({ stt: async () => ({ text: '' }), fallback: async () => 'fb', readFile: read })('/t/a.oga'), 'fb');
  assert.equal(await createAudioTranscriber({ stt, fallback: async () => 'mp3-fb', readFile: read })('/t/a.mp3'), 'mp3-fb');
  assert.equal(await createAudioTranscriber({ stt: bad, fallback: async () => { throw new Error('y'); }, readFile: read })('/t/a.oga'), null);
  assert.equal(await createAudioTranscriber({ fallback: async () => null, readFile: read })('/t/a.oga'), null);
});

test('worker transcribes a forwarded voice message into text for the agent', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-fwd-voice-'));
  const projects = path.join(home, 'projects');
  // Root runs an admin worker on the given data folder; any other user is a client with its own.
  const data = process.getuid?.() === 0 ? path.join(home, 'data') : path.join(home, '.local/share/agy-bot');
  const captured = path.join(home, 'prompts.jsonl');
  const fakeAgent = path.join(home, 'fake-agy.mjs');
  fs.mkdirSync(path.join(projects, 'app'), { recursive: true }); fs.mkdirSync(data, { recursive: true });
  // A client worker starts nothing until it has a project.
  fs.writeFileSync(path.join(data, 'state.json'), JSON.stringify({ onboarding: { step: 'done' }, currentProject: 'app' }));
  fs.writeFileSync(fakeAgent, `#!/usr/bin/env node
import fs from 'node:fs';
const argv = process.argv.slice(2);
if (argv[0] === 'models') process.exit(0);
const prompt = argv[argv.indexOf('-p') + 1] || '';
fs.appendFileSync(process.env.AGY_TEST_PROMPTS, JSON.stringify(prompt) + '\\n');
const text = prompt.includes('verbatim transcript') ? 'let us call tomorrow at ten' : 'accepted';
console.log(JSON.stringify({ event: 'result', result: { response: text, status: 'SUCCESS' } }));
`, { mode: 0o700 });
  const envFile = path.join(home, '.env');
  fs.writeFileSync(envFile, `DEFAULT_AGENT=agy\nAGY_BIN=${fakeAgent}\n`);
  const child = spawn(process.execPath, [path.resolve('src/bot/bot.mjs')], {
    cwd: home,
    env: { HOME: home, PATH: process.env.PATH, AGY_WORKER_MODE: '1', AGY_ADMIN_MODE: '1', AGY_ADMIN_ENV_FILE: envFile,
      AGY_BOT_DATA_DIR: data, OWNER_ID: '123', PROJECTS_DIR: projects, DEFAULT_AGENT: 'agy', AGY_BIN: fakeAgent, AGY_TEST_PROMPTS: captured },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) { const ex = new Promise((r) => child.once('exit', r)); child.kill(); await ex; }
    fs.rmSync(home, { recursive: true, force: true });
  });
  let errors = '';
  child.stderr.on('data', (c) => { errors += c; });
  child.on('message', (request) => {
    if (request.type !== 'request') return;
    if (request.method === 'downloadFile') { child.send({ type: 'response', id: request.id, result: Buffer.from('OggS-fake-voice-bytes').toString('base64') }); return; }
    const result = request.method === 'getFile' ? { file_path: 'voice/file_1.oga' } : { message_id: 50 };
    child.send({ type: 'response', id: request.id, result: { ok: true, result } });
  });
  const chat = { id: 123, type: 'private' };
  child.send({ type: 'update', update: { message: { chat, from: { id: 123 }, message_id: 1, date: 1,
    forward_origin: { type: 'user', sender_user: { first_name: 'Nikita' } }, voice: { file_id: 'v1', duration: 3 } } } });
  child.send({ type: 'update', update: { message: { chat, from: { id: 123 }, message_id: 2, text: 'What did he say?' } } });
  const read = () => (fs.existsSync(captured) ? fs.readFileSync(captured, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  for (let i = 0; i < 200 && !read().some((p) => p.includes('What did he say?')) && child.exitCode === null; i++) await new Promise((r) => setTimeout(r, 25));
  const prompts = read();
  const batch = prompts.find((p) => p.includes('What did he say?'));
  assert.ok(batch, `${errors}\n${JSON.stringify(prompts)}`);
  assert.match(batch, /Forwarded from Nikita/);
  assert.match(batch, /transcript: let us call tomorrow at ten/);
  assert.doesNotMatch(batch, /listen to it:/);
});

test('buildBatchPrompt lists the owner\'s files apart from his words', () => {
  const r = buildBatchPrompt([
    { forwarded: false, text: 'What changed?', attached: '' },
    { forwarded: false, text: '', attached: '[photo: /tmp/1.jpg]' },
    { forwarded: false, text: 'after', attached: '[file a.csv: /tmp/a.csv]' },
  ]);
  assert.equal(r.count, 2);
  assert.equal(r.instruction, 'What changed?\nafter');
  assert.match(r.prompt, /\[1\] \[photo: \/tmp\/1\.jpg\]\n\n\[2\] \[file a\.csv: \/tmp\/a\.csv\]\nMessage caption: after/);
  assert.match(buildBatchPrompt([{ forwarded: false, text: '', attached: '[photo: /tmp/1.jpg]' }]).prompt, /briefly say what is in it/);
});
