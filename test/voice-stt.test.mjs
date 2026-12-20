import test from 'node:test';
import assert from 'node:assert/strict';
import { createStt, filterTranscript } from '../src/voice/voice-stt.mjs';

test('short room sounds are dropped without suppressing answers or contextual speech', () => {
  for (const text of ['Oh!', 'Ahh...', 'Uh-uh', '[sigh]', 'Mmm', 'Oh, oh', '[noise]']) {
    assert.equal(filterTranscript({text,duration:1}), '');
  }
  for (const text of ['Yes', 'No', 'Stop!', 'Repeat', 'Why?', 'Oh, continue', 'And at what time?', 'Sound of the sea']) {
    assert.equal(filterTranscript({text,duration:.5}), text);
  }
});

test('verbose Whisper rejects silence, unreliable segments and short artifacts, not short commands', () => {
  for (const text of ['Thank you.', 'Bye!', 'Subtitles by John', 'Subtitles...', 'To be continued…']) {
    assert.equal(filterTranscript({text,duration:1}), '');
    assert.equal(filterTranscript({text,duration:6},{duration:6,rms:430}), '');
  }
  assert.equal(filterTranscript({duration:2,segments:[{text:'noise',no_speech_prob:.9},{text:'no',avg_logprob:-2},{text:'Stop!',avg_logprob:-.1}]}),'Stop!');
  assert.equal(filterTranscript({text:'Bye, do not run it.',duration:1}),'Bye, do not run it.');
  assert.equal(filterTranscript({text:'Yes',duration:.4}),'Yes');
});
import { microphone } from '../src/miniapp/web/microphone.js';

const audio = (type, size=2400) => ({ headers:{'content-type':type}, async *[Symbol.asyncIterator]() { yield Buffer.alloc(size); } });

test('STT checks configuration, size and MIME before proxying audio', async () => {
  for (const key of [null,'   ']) {
    await assert.rejects(createStt(key, () => assert.fail('unexpected Groq request'))(audio('audio/mp4')), {status:503});
  }
  const stt = createStt('fake', async (url, opts) => {
    assert.equal(opts.headers.authorization, 'Bearer fake');
    assert.equal(opts.body.get('file').name, 'voice.webm');
    assert.equal(opts.body.get('language'), 'en');
    return Response.json({ text:' test ' });
  });
  await assert.rejects(stt(audio('video/mp4')), {status:415});
  await assert.rejects(stt(audio('audio/mp4', 512001)), {status:413});
  const res = await stt(audio('audio/webm;codecs=opus'));
  assert.equal(res.text, 'test');
  assert.equal(res.provider, 'groq');
  assert.ok(Number.isFinite(res.stt_ms));
});

test('STT checks that upload is still allowed after reading the audio', async () => {
  let uploads = 0;
  const stt = createStt('fixture', async () => { uploads++; return Response.json({ text: 'Example' }); });
  let allowed = true;
  async function* recording() { yield Buffer.alloc(2400); allowed = false; }
  const req = { headers: { 'content-type': 'audio/ogg' }, [Symbol.asyncIterator]: recording };
  await assert.rejects(stt(req, { allowed: () => allowed }));
  assert.equal(uploads, 0);
});

test('STT supports two overlapping notes without removing its concurrency limit', async () => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let requests = 0;
  const stt = createStt('fixture', async () => {
    if (++requests === 2) started.resolve();
    await release.promise;
    return Response.json({ text: 'Example' });
  }, undefined, { concurrency: 2 });
  const first = stt(audio('audio/ogg'));
  const second = stt(audio('audio/ogg'));
  await started.promise;
  await assert.rejects(stt(audio('audio/ogg')), { status: 429 });
  release.resolve();
  assert.deepEqual((await Promise.all([first, second])).map(r => r.text), ['Example', 'Example']);
  assert.equal((await stt(audio('audio/ogg'))).text, 'Example');
});

test('Groq receives the full Whisper model or STT_MODEL override and a static RU+EN glossary', async t => {
  const previous = process.env.STT_MODEL;
  t.after(() => {
    if (previous === undefined) delete process.env.STT_MODEL;
    else process.env.STT_MODEL = previous;
  });
  const forms = [];
  const fetcher = async (_, { body }) => { forms.push(body); return Response.json({ text:'Example' }); };
  delete process.env.STT_MODEL;
  await createStt('fixture', fetcher)(audio('audio/wav'));
  process.env.STT_MODEL = 'whisper-large-v3-turbo';
  await createStt('fixture', fetcher)(audio('audio/webm'));
  await createStt('fixture', fetcher, '  ')(audio('audio/ogg'));
  assert.deepEqual(forms.map(f => f.get('model')), ['whisper-large-v3','whisper-large-v3-turbo','whisper-large-v3']);
  for (const form of forms) {
    const prompt = form.get('prompt');
    assert.equal(prompt, 'Hello! This is an ordinary conversation in English with technical terms: Orbit, Codex, Claude, Opus, Sonnet, Telegram, worktree, deploy, orchestrator.');
    assert.equal(form.get('language'), 'en');
    assert.equal(form.get('response_format'), 'verbose_json');
  }
});

test('closing panel while permission is pending releases late microphone', async () => {
  let grant, closed = false;
  const mic = microphone({ AudioContext:class { async resume(){} async close(){} }, navigator:{ mediaDevices:{getUserMedia:()=>new Promise(r => {grant=r;})} } });
  const starting = mic.start();
  mic.abort();
  grant({getTracks:()=>[{stop(){closed=true;}}]});
  await starting;
  assert.ok(closed);
});
