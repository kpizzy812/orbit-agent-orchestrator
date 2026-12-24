import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

const botPath = fileURLToPath(new URL('../src/bot/bot.mjs', import.meta.url));
const owner = { id: 123, language_code: 'en' };
const RU_LISTEN = '\u041e\u0431\u044f\u0437\u0430\u0442\u0435\u043b\u044c\u043d\u043e \u043f\u0440\u043e\u0441\u043b\u0443\u0448\u0430\u0439 \u044d\u0442\u043e\u0442 \u0430\u0443\u0434\u0438\u043e\u0444\u0430\u0439\u043b \u0447\u0435\u0440\u0435\u0437 \u0438\u043d\u0441\u0442\u0440\u0443\u043c\u0435\u043d\u0442 \u0447\u0442\u0435\u043d\u0438\u044f \u0444\u0430\u0439\u043b\u043e\u0432.';
const ruRawAudioPrompt = (filePath, caption = '') => [
  `\u041f\u043e\u043b\u044c\u0437\u043e\u0432\u0430\u0442\u0435\u043b\u044c \u043e\u0442\u043f\u0440\u0430\u0432\u0438\u043b \u0433\u043e\u043b\u043e\u0441\u043e\u0432\u043e\u0435 \u0441\u043e\u043e\u0431\u0449\u0435\u043d\u0438\u0435 \u0438\u0437 Telegram (\u0430\u0443\u0434\u0438\u043e\u0444\u0430\u0439\u043b: ${filePath}).`,
  RU_LISTEN,
  '\u0412 \u043f\u0435\u0440\u0432\u043e\u0439 \u0441\u0442\u0440\u043e\u043a\u0435 \u043e\u0442\u0432\u0435\u0442\u0430 \u043a\u043e\u0440\u043e\u0442\u043a\u043e \u043d\u0430\u043f\u0438\u0448\u0438 \u0432 \u0444\u043e\u0440\u043c\u0430\u0442\u0435 "\uD83C\uDFA4 <\u0441\u0443\u0442\u044c \u0443\u0441\u043b\u044b\u0448\u0430\u043d\u043d\u043e\u0433\u043e>", \u0430 \u0437\u0430\u0442\u0435\u043c \u0441\u0440\u0430\u0437\u0443 \u0432\u044b\u043f\u043e\u043b\u043d\u0438 \u0437\u0430\u043f\u0440\u043e\u0441 \u043f\u043e\u043b\u044c\u0437\u043e\u0432\u0430\u0442\u0435\u043b\u044f.',
  caption ? `\u041f\u043e\u0434\u043f\u0438\u0441\u044c \u043a \u0441\u043e\u043e\u0431\u0449\u0435\u043d\u0438\u044e: ${caption}` : '',
].filter(Boolean).join('\n');

async function bootRecoveredBot(t, { task, sttResult = { ok: true, text: 'Fix the webhook timeout' }, fallbackCli = '/nonexistent', createAudio = true }) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-voice-resume-'));
  const admin = process.getuid?.() === 0;
  const data = admin ? path.join(dir, 'data') : path.join(dir, '.local/share/agy-bot');
  const projects = path.join(dir, 'projects');
  const envFile = path.join(dir, 'worker.env');
  const claudeCli = path.join(dir, 'claude-fake.mjs');
  const preload = path.join(dir, 'mock.mjs');
  const audioFile = path.join(dir, 'voice-1.ogg');
  await fs.mkdir(data, { recursive: true });
  await fs.mkdir(path.join(projects, 'fixture'), { recursive: true });
  if (createAudio) await fs.writeFile(audioFile, Buffer.alloc(1600, 7));

  const hydratedTask = typeof task === 'function' ? task(audioFile) : task;
  const jobKey = hydratedTask.jobKey || `dm:${owner.id}:fixture:claude:${path.join(projects, 'fixture')}`;
  await fs.writeFile(path.join(data, 'state.json'), JSON.stringify({
    onboarding: { step: 'done' },
    currentProject: 'fixture',
    currentAgent: 'claude',
    jobs: {
      [jobKey]: {
        active: {
          id: 1,
          jobKey,
          chatId: owner.id,
          threadId: 0,
          projectKey: 'fixture',
          agentId: 'claude',
          workdir: path.join(projects, 'fixture'),
          voiceSenderId: owner.id,
          displayTitle: 'Voice',
          ...hydratedTask,
        },
        queued: [],
      },
    },
  }));
  await fs.writeFile(envFile, '');
  // A client worker (not root) takes speech keys only from its own voice.env, never from the server environment.
  if (!admin) await fs.writeFile(path.join(data, 'voice.env'), 'STT_API_KEY=fixture-key\n', { mode: 0o600 });
  await fs.writeFile(claudeCli, `#!${process.execPath}
const args = process.argv.slice(2);
if (args.includes('models') || args.includes('--version')) process.exit(0);
const prompt = args.includes('--input-format')
  ? await new Promise(resolve => process.stdin.once('data', chunk => {
      process.stdin.pause();
      const message = JSON.parse(String(chunk).trim().split('\\n')[0]).message;
      resolve(typeof message.content === 'string' ? message.content : message.content[0].text);
    }))
  : args[args.indexOf('-p') + 1];
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'fixture-session' }));
console.log(JSON.stringify({ type: 'result', result: 'DONE:' + prompt }));
`, { mode: 0o700 });
  await fs.writeFile(preload, `
import { ChildProcess } from 'node:child_process';
const spawn = ChildProcess.prototype.spawn;
ChildProcess.prototype.spawn = function(options) {
  const result = spawn.call(this, options);
  if (this.spawnargs?.includes(${JSON.stringify(claudeCli)})) {
    this.once('spawn', () => process.send({ fixture: 'spawn', argv: this.spawnargs }));
    if (this.stdin && this.spawnargs.includes('--input-format')) {
      const write = this.stdin.write;
      this.stdin.write = (frame, ...rest) => {
        process.send({ fixture: 'prompt', frame: String(frame) });
        return write.call(this.stdin, frame, ...rest);
      };
    }
  }
  return result;
};
globalThis.fetch = async (url) => {
  if (String(url) !== 'https://api.groq.com/openai/v1/audio/transcriptions') throw Error('Unexpected fetch: ' + url);
  process.send({ fixture: 'stt' });
  const res = ${JSON.stringify(sttResult)};
  if (!res.ok) return new Response(res.body || 'error', { status: res.status || 500 });
  return Response.json({ text: res.text, duration: 3 });
};
`);

  const child = spawn(process.execPath, ['--import', preload, botPath], {
    cwd: dir,
    env: {
      HOME: dir,
      PATH: process.env.PATH,
      AGY_WORKER_MODE: '1',
      OWNER_ID: String(owner.id),
      ...(admin ? { AGY_ADMIN_MODE: '1', AGY_BOT_DATA_DIR: data, AGY_ADMIN_ENV_FILE: envFile, STT_API_KEY: 'fixture-key' } : {}),
      PROJECTS_DIR: projects,
      DEFAULT_AGENT: 'claude',
      CLAUDE_BIN: claudeCli,
      AGY_BIN: fallbackCli,
      GEMINI_BIN: '/nonexistent',
      CODEX_BIN: '/nonexistent',
      ORBIT_LANG: 'en',
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const gone = new Promise((resolve) => child.once('exit', resolve));
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await gone;
    await fs.rm(dir, { recursive: true, force: true });
  });

  let diagnostics = '';
  for (const stream of [child.stderr, child.stdout]) stream.on('data', chunk => { diagnostics += chunk; });
  const events = [];
  let msgId = 100;
  child.on('message', (message) => {
    events.push(message);
    if (message.type !== 'request') return;
    if (child.connected) {
      const result = message.method === 'sendMessage' ? { message_id: msgId++, text: message.payload.text } : true;
      child.send({ type: 'response', id: message.id, result: { ok: true, result } }, () => {});
    }
  });

  async function waitFor(fn, label, timeoutMs = 6000) {
    const until = performance.now() + timeoutMs;
    while (performance.now() < until) {
      const hit = events.find(fn);
      if (hit) return hit;
      if (child.exitCode !== null) break;
      await delay(10);
    }
    assert.fail(`${label}: ${diagnostics}\n${JSON.stringify(events)}`);
  }

  return { events, waitFor, audioFile, dataDir: data };
}

test('resumed voice task on Claude transcribes audio instead of sending raw audio prompt', { timeout: 12_000 }, async (t) => {
  const { events, waitFor, audioFile } = await bootRecoveredBot(t, {
    task: (file) => ({
      audioPath: file,
      hasVoice: true,
      explicitConvId: 'existing-conv-1',
      prompt: ruRawAudioPrompt(file, 'urgent'),
      caption: 'urgent',
    }),
  });
  const promptEvt = await waitFor(e => e.fixture === 'prompt', 'Claude launch prompt');
  assert.ok(events.some(e => e.fixture === 'stt'), 'STT must run before resuming Claude');
  assert.ok(
    events.some(e => e.method === 'sendMessage' && /Transcribing voice message/i.test(e.payload?.text || '')),
    'status message should show transcription while resuming raw voice task'
  );
  assert.match(promptEvt.frame, /Fix the webhook timeout/);
  assert.match(promptEvt.frame, /Addition: urgent/);
  assert.ok(!promptEvt.frame.includes(RU_LISTEN), 'Claude must never receive raw audio listening instructions');
  assert.ok(!promptEvt.frame.includes(audioFile), 'Claude must never receive raw .ogg path');
});

test('resumed voice task on Claude with missing audio reports error and never launches Claude', { timeout: 12_000 }, async (t) => {
  const { events, waitFor } = await bootRecoveredBot(t, {
    createAudio: false,
    task: (file) => ({
      audioPath: file,
      hasVoice: true,
      explicitConvId: 'existing-conv-2',
      prompt: ruRawAudioPrompt(file),
    }),
  });
  const errMsg = await waitFor(
    e => e.method === 'sendMessage' && /cannot read audio directly/i.test(e.payload?.text || ''),
    'error message when audio cannot be transcribed'
  );
  await delay(150);
  assert.match(errMsg.payload.text, /cannot read audio directly/i);
  assert.ok(!events.some(e => e.fixture === 'spawn'), 'Claude must not be spawned when transcription fails');
});

test('resumed voice task on Claude when STT fails reports error with reason and never launches Claude', { timeout: 12_000 }, async (t) => {
  const { events, waitFor } = await bootRecoveredBot(t, {
    sttResult: { ok: false, status: 500, body: 'upstream error' },
    task: (file) => ({
      audioPath: file,
      hasVoice: true,
      explicitConvId: 'existing-conv-2b',
      prompt: ruRawAudioPrompt(file),
    }),
  });
  const errMsg = await waitFor(
    e => e.method === 'sendMessage' && /cannot read audio directly/i.test(e.payload?.text || ''),
    'error message when STT fails'
  );
  await delay(150);
  assert.ok(events.some(e => e.fixture === 'stt'), 'STT must be attempted');
  assert.match(errMsg.payload.text, /Could not recognize the speech/i);
  assert.ok(!events.some(e => e.fixture === 'spawn'), 'Claude must not be spawned when STT fails');
});

test('resumed task with raw audio prompt but stripped audioPath still transcribes on Claude', { timeout: 12_000 }, async (t) => {
  const { events, waitFor, audioFile } = await bootRecoveredBot(t, {
    task: (file) => ({
      hasVoice: true,
      explicitConvId: 'existing-conv-3',
      prompt: ruRawAudioPrompt(file),
    }),
  });
  const promptEvt = await waitFor(e => e.fixture === 'prompt', 'Claude launch prompt');
  assert.ok(events.some(e => e.fixture === 'stt'), 'STT must run for raw audio prompt even if audioPath was cleared');
  assert.match(promptEvt.frame, /Fix the webhook timeout/);
  assert.ok(!promptEvt.frame.includes(RU_LISTEN));
  assert.ok(!promptEvt.frame.includes(audioFile));
});

test('resumed voice task on Claude that was already transcribed resumes normally without STT', { timeout: 12_000 }, async (t) => {
  const { events, waitFor } = await bootRecoveredBot(t, {
    createAudio: false,
    task: () => ({
      hasVoice: true,
      explicitConvId: 'existing-conv-4',
      prompt: 'Already transcribed request',
    }),
  });
  const promptEvt = await waitFor(e => e.fixture === 'prompt', 'Claude launch prompt');
  assert.ok(!events.some(e => e.fixture === 'stt'), 'already transcribed task should not call STT again');
  assert.match(promptEvt.frame, /Already transcribed request/);
});

test('task prepared under audio-capable agent (agy) and later run on Claude transcribes via STT', { timeout: 12_000 }, async (t) => {
  const { events, waitFor, audioFile } = await bootRecoveredBot(t, {
    task: (file) => ({
      audioPath: file,
      hasVoice: true,
      explicitConvId: 'existing-conv-5',
      prompt: ruRawAudioPrompt(file),
      telegramVoice: {
        fileId: 'file-1',
        ext: '.ogg',
        voice: true,
        audioPath: file,
        prepared: { agentId: 'agy', audioPath: file },
      },
    }),
  });
  const promptEvt = await waitFor(e => e.fixture === 'prompt', 'Claude launch prompt');
  assert.ok(events.some(e => e.fixture === 'stt'), 'Claude must transcribe instead of reusing agy audio-only preparation');
  assert.match(promptEvt.frame, /Fix the webhook timeout/);
  assert.ok(!promptEvt.frame.includes(RU_LISTEN));
  assert.ok(!promptEvt.frame.includes(audioFile));
});
