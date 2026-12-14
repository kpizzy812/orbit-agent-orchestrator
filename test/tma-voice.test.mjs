import test from 'node:test';
import assert from 'node:assert/strict';
import { eventReader, readStream, speech, turnReader, validTargets } from '../src/miniapp/web/voice.js';

test('orchestra accepts one to four distinct available targets including the moderator', () => {
  const names = new Set(['orchestrator', 'a', 'b', 'c', 'd']);
  for (const ids of [['a'], ['orchestrator'], ['a', 'b', 'c', 'orchestrator']]) assert.ok(validTargets(ids, names));
  for (const ids of [[], [''], ['a', 'a'], ['a', 'gone'], [...names]]) assert.equal(validTargets(ids, names), false);
});

test('polling skips history, consumes unselected events and delivers meeting summary once', () => {
  const read = eventReader();
  const events = ['a', 'b', 'orchestrator', 'a', 'b', 'orchestrator', 'other'].map((target, seq) => ({ target, seq, text: String(seq) }));
  assert.deepEqual(read(events.slice(0, 1), ['a']), []);
  assert.deepEqual(read(events.slice(0, 4), ['a']), [events[3]]);
  assert.deepEqual(read(events.toReversed(), ['a', 'b']), events.slice(4, 6));
  assert.deepEqual(read(events, ['other']), []);
  const empty = eventReader();
  empty([], ['a']);
  assert.deepEqual(empty(events, ['a']), [events[0], events[3]]);
});

function setup() {
  const listeners = [], sent = [], spoken = [], states = [];
  class Recognition {
    start() { listeners.push(this); }
    abort() { this.aborted = true; this.onend(); }
    result(transcript, isFinal = true) {
      this.onresult({ resultIndex: 0, results: [{ 0: { transcript }, isFinal }] });
    }
  }
  const synth = {
    getVoices: () => [{ lang: 'fr-FR' }, { lang: 'en-US', name: 'one' }, { lang: 'en-GB', name: 'two' }],
    speak(line) { spoken.push(line); },
    cancel() { this.cancelled = true; spoken.at(-1).onend(); },
  };
  const voice = speech({ webkitSpeechRecognition: Recognition, speechSynthesis: synth,
    SpeechSynthesisUtterance: class { constructor(text) { this.text = text; } },
  }, text => sent.push(text), text => states.push(text));
  return { voice, listeners, sent, spoken, states, synth };
}

test('explicit start, local-language voices, sequential playback, barge-in and stale callbacks', () => {
  const { voice, listeners, sent, spoken, synth } = setup();
  voice.barge(false); // RTC preference must not suppress local recognition.
  voice.say('before start', 0);
  assert.equal(spoken.length + listeners.length, 0);
  voice.start();
  voice.start();
  assert.equal(listeners.length, 1);
  const [rec] = listeners;
  assert.equal(rec.lang, 'en-US');
  voice.say('Hello', 0);
  voice.say('Good day', 1);
  voice.say('Do not read', 2);
  assert.equal(spoken.length, 1);
  spoken[0].onend();
  assert.deepEqual(spoken.map(s => s.voice.name), ['one', 'two']);
  rec.result('good day!');
  assert.ok(!synth.cancelled);
  rec.result('wait', false);
  assert.ok(synth.cancelled);
  assert.deepEqual(sent, []);
  assert.equal(spoken.length, 2);
  rec.result('wait a minute');
  voice.stop();
  rec.result('late result');
  assert.ok(rec.aborted);
  assert.deepEqual(sent, ['wait a minute']);
});

test('recognition restarts after end but not after stop or permission denial', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { voice, listeners, states } = setup();
  voice.start();
  listeners[0].onend();
  t.mock.timers.tick(500);
  assert.equal(listeners.length, 2);
  listeners[1].onend();
  voice.stop();
  t.mock.timers.tick(500);
  assert.equal(listeners.length, 2);
  voice.start();
  listeners[2].onerror({ error: 'not-allowed' });
  t.mock.timers.tick(500);
  assert.equal(listeners.length, 3);
  assert.equal(voice.active, false);
  assert.match(states.at(-1), /permission/);
});

test('missing browser APIs leave voice off', () => {
  const voice = speech({}, assert.fail, assert.fail);
  voice.start();
  voice.say('answer', 1);
  assert.equal(voice.active, false);
  assert.equal(voice.supported, false);
  assert.equal(voice.canSpeak, false);
});


test('fetch SSE handles split UTF-8, heartbeats, malformed frames and CRLF', async () => {
  const event = { target:'a', turn:'1', text:'Done.', done:false };
  const bytes = new TextEncoder().encode(`: connected\n\ndata: {\n\ndata: ${JSON.stringify(event)}\r\n\r\ndata: {}\n\n`);
  const signal = new AbortController().signal;
  const seen = [];
  await readStream((path, body, options) => {
    assert.equal(path, '/api/orchestra/stream');
    assert.equal(body, undefined);
    assert.deepEqual(options, { signal, stream:true });
    return new ReadableStream({ start(c) {
      for (const byte of bytes) c.enqueue(Uint8Array.of(byte));
      c.close();
    } });
  }, signal, e => seen.push(e));
  assert.deepEqual(seen, [event]);
});

test('cumulative speech precedes done and polling/SSE finals share one row in either order', () => {
  const rows = [], spoken = [];
  const reader = turnReader(() => {
    const index = rows.length;
    return text => { rows[index] = text; };
  }, (text, slot) => spoken.push([text, slot]));
  const push = (text, done = false, target = 'a') => reader.update({ target, turn:'1', text, done }, target, target === 'a' ? 1 : 2);
  push('Hel');
  assert.deepEqual(spoken, []);
  push('Hello! A');
  push('Hello! A');
  push('Hel');
  assert.deepEqual(spoken, [['a. Hello!', 1]]);
  push('Yes', true, 'b');
  push('Yes!', false, 'b');
  push('Hello! Answer. Tail', true);
  push('Hello! Answer. Tail', true);
  assert.deepEqual(rows, ['Hello! Answer. Tail', 'Yes']);
  assert.deepEqual(spoken.slice(1), [['b. Yes', 2], ['Answer.', 1], ['Tail', 1]]);
});

test('barge-in mutes remaining text; changing targets fences old turns and new snapshot', () => {
  const spoken = [], rows = [];
  const reader = turnReader(() => text => rows.push(text), text => spoken.push(text));
  const push = (turn, text, done = false) => reader.update({ target:'a', turn, text, done }, 'a', 1);
  push('1', 'One.');
  reader.interrupt();
  push('1', 'One. Two.', true);
  assert.equal(rows.at(-1), 'One. Two.');
  push('2', 'Start');
  reader.reset();
  const poll = eventReader(event => reader.update(event, null));
  poll([{ seq:8, target:'a', turn:'3' }], ['a']);
  push('2', 'Start and end.', true);
  push('3', 'Story.', true);
  push('4', 'New.');
  assert.deepEqual(spoken, ['a. One.', 'a. New.']);
});

test('server STT records during upload, rejects delayed echo and aborts pending recognition', async t => {
  t.mock.timers.enable({ apis:['setInterval'] });
  let now = 0, power = 0, starts = 0, released = false;
  t.mock.method(performance, 'now', () => now);
  const track = { stop() { released = true; } };
  const requests = [], sent = [], spoken = [];
  const browser = {
    navigator:{ mediaDevices:{ getUserMedia:async () => ({ getTracks:() => [track], getAudioTracks:() => [track] }) } },
    AudioContext:class {
      async resume() {}
      async close() {}
      createAnalyser() { return { getFloatTimeDomainData: samples => samples.fill(power) }; }
      createMediaStreamSource() { return { connect() {} }; }
    },
    MediaRecorder:class {
      start() { starts++; this.state = 'recording'; }
      stop() {
        this.state = 'inactive';
        this.ondataavailable({ data:new Blob([new Uint8Array(1200)]) });
        this.onstop();
      }
    },
    SpeechSynthesisUtterance:class {},
    speechSynthesis:{ speak:line => spoken.push(line), getVoices:() => [], cancel:() => spoken.at(-1).onend() },
  };
  const api = (path, blob, { signal }) => new Promise(resolve => requests.push({ signal, resolve }));
  const voice = speech(browser, text => sent.push(text), () => {}, api);
  function record(level, silenceMs = 1500) {
    for (let i = 0; i < 12 + silenceMs / 50; i++) {
      power = i < 12 ? level : 0;
      now += 50;
      t.mock.timers.tick(50);
    }
  }
  voice.useServer(true);
  voice.start();
  await new Promise(resolve => setImmediate(resolve));
  voice.say('Echo check.', 0);
  record(.025);
  assert.equal(requests.length, 0);
  record(.1, 1000);
  assert.equal(requests.length, 0); // A breath is not the end of the phrase.
  record(.1);
  assert.equal(starts, 2);
  voice.setSilence(900);
  record(.1, 900);
  assert.equal(starts, 3);
  assert.equal(requests.length, 1);
  t.mock.method(Date, 'now', () => Number.MAX_SAFE_INTEGER);
  requests[0].resolve({ text:'echo check' });
  await Promise.resolve();
  assert.deepEqual(sent, []);
  requests[1].resolve({ text:'Question' });
  await Promise.resolve();
  record(.1);
  voice.stop();
  assert.ok(released && requests[2].signal.aborted);
  requests[2].resolve({ text:'Late' });
  await Promise.resolve();
  assert.deepEqual(sent, ['Question']);
});


test('numeric and string turn IDs, replayed sentence and polling share one spoken row', () => {
  const rows=[], spoken=[];
  const reader=turnReader(()=>{
    const index=rows.length;
    return text=>{rows[index]=text;};
  },text=>spoken.push(text),()=>false);
  const push=(turn,text,done=false)=>reader.update({target:'orchestrator',turn,text,done},'Orchestrator',0);
  const first='All checked.';
  push('42',first);
  push('42',`${first} ${first} Next.`);
  push('42',`${first} Next. ${first} Next.`);
  push(42,`${first} Next.`,true);
  push('42',`${first} Next.`,true);
  assert.deepEqual(rows,[`${first} Next.`]);
  assert.deepEqual(spoken,[first,'Next.']);
  push('43',first,true);
  assert.deepEqual(spoken,[first,'Next.',first]);
});


test('header-only chunks never create a bubble or speech, even before markdown closes',()=>{
  const spoken=[],rows=[];
  const turns=turnReader(()=>{
    const index=rows.length;
    return text=>{rows[index]=text;};
  },text=>spoken.push(text),()=>false);
  const push=(text,done=false)=>turns.update({target:'orchestrator',turn:'1',text,done},'Orbit',0);
  const header='🎤 What is it?\n🎤 **Another request.**\n\n';
  push('🎤 What is it?');push(header);
  assert.deepEqual([rows,spoken],[[],[]]);
  push(header+'**Already done.');
  push(header+'**Already done.** *All* fine.',true);
  push(header+'**Already done.** *All* fine.',true);
  assert.deepEqual(rows,['Already done. All fine.']);
  assert.deepEqual(spoken,['Already done.','All fine.']);
});
