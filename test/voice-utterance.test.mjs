import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { microphone } from '../src/miniapp/web/microphone.js';
import { utteranceJoiner } from '../src/miniapp/web/voice.js';

// Synthetic recorder and level meter: no audio, no network. Time is simulated.
function rig(t, texts) {
  mock.timers.enable({ apis:['setInterval', 'setTimeout'] });
  let clock = 0, loud = false;
  const realPerf = globalThis.performance;
  Object.defineProperty(globalThis, 'performance', { value:{ now:() => clock }, configurable:true });
  t.after(() => { mock.timers.reset(); Object.defineProperty(globalThis, 'performance', { value:realPerf, configurable:true }); });
  class Recorder {
    static isTypeSupported() { return true; }
    constructor() { this.state = 'inactive'; }
    start() { this.state = 'recording'; }
    stop() {
      this.state = 'inactive';
      this.ondataavailable({ data:new Blob([new Uint8Array(2000)]) });
      this.onstop();
    }
  }
  const track = { muted:false, readyState:'live' };
  const got = [], calls = [], nothing = [];
  let context;
  const mic = microphone({
    MediaRecorder:Recorder,
    AudioContext:class {
      state = 'running';
      constructor() { context = this; }
      async resume() { this.state = 'running'; }
      async close() {}
      createAnalyser() { return { fftSize:0, getFloatTimeDomainData(a) { a.fill(loud ? .2 : 0); } }; }
      createMediaStreamSource() { return { connect() {} }; }
    },
    navigator:{ mediaDevices:{ getUserMedia:async () => ({ getTracks:() => [], getAudioTracks:() => [track] }) } },
  }, async () => { calls.push(clock); let x = texts.shift(); if (typeof x === 'function') x = await x(); if (x instanceof Error) throw x; return { text:x }; },
  (text, echo, more, lost, cont) => got.push([text, more, Boolean(lost), Boolean(cont)]), () => {}, () => {}, e => assert.fail(e),
  undefined, undefined, undefined, undefined, () => nothing.push(1));
  const run = async (ms, level) => {
    loud = level;
    for (let i = 0; i < ms / 30; i++) { clock += 30; mock.timers.tick(30); await Promise.resolve(); }
    for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r));
  };
  return { mic, get context() { return context; }, got, calls, nothing, run, abort:() => mic.abort() };
}

test('breath-length pauses never split an utterance; the length limit marks parts as continued', async t => {
  const r = rig(t, ['first part', 'second part']);
  await r.mic.start();
  await r.run(400, true);
  for (let i = 0; i < 6; i++) { await r.run(600, false); await r.run(2000, true); } // 600 ms breaths, 1500 ms threshold
  assert.deepEqual(r.got, [], '600 ms breaths below the silence threshold never cut the recording');
  await r.run(10000, true);
  await r.run(100, false);
  assert.equal(r.got[0]?.[1], true, 'cut by the length limit, flagged as more');
  await r.run(3000, true);
  await r.run(2000, false); // natural end
  assert.deepEqual(r.got.map(x => x[1]), [true, false]);
  r.abort();
});

test('a held part is released when no continuation follows; short speech is not delayed', async t => {
  const r = rig(t, ['tail', 'short']);
  await r.mic.start();
  await r.run(20100, true);
  assert.deepEqual(r.got, [['tail', true, false, false]]);
  await r.run(4000, false); // user stopped exactly at the limit
  assert.deepEqual(r.got.at(-1), ['', false, false, false], 'release flushes the held part');
  await r.run(500, true);
  await r.run(1700, false);
  assert.deepEqual(r.got.at(-1), ['short', false, false, false], 'ordinary phrase goes out with no extra hold');
  r.abort();
});

test('joiner: one message per utterance, parts in order, nothing across resets', () => {
  const sent = [];
  const j = utteranceJoiner(x => sent.push(x), 1000);
  j.push('one', true); j.push('two', true); j.push('three', false);
  j.push('separate', false);
  assert.deepEqual(sent, ['one two three', 'separate']);
  j.push('old call', true);
  j.reset();
  j.push('new call', false);
  assert.deepEqual(sent.slice(2), ['new call']);
  j.push('lengthy', true);
  mock.timers.enable({ apis:['setTimeout'] });
  const bad = [];
  const k = utteranceJoiner(x => sent.push(x), 1000, () => bad.push('repeat'));
  k.push('start', true);
  mock.timers.tick(1000);
  assert.deepEqual(bad, ['repeat'], 'a continuation that never arrives is not sent as a whole request');
  k.push('first', true); k.push('', true, true); k.push('third', false);
  assert.deepEqual(bad, ['repeat', 'repeat'], 'a lost middle part rejects the whole utterance once');
  assert.ok(!sent.some(x => /start|first|third/.test(x)));
  k.push('start', true); k.reset(); mock.timers.tick(5000);
  assert.equal(bad.length, 2, 'hang-up drops a held part without any request');
  k.push('quick', false);
  assert.equal(sent.at(-1), 'quick', 'a short phrase right after is unaffected');
  mock.timers.reset();
});

test('an empty or failed middle part of a split utterance is reported as lost, not skipped', async t => {
  const r = rig(t, ['start of a long phrase', '', 'end']);
  await r.mic.start();
  await r.run(20100, true);
  await r.run(20100, true);
  await r.run(2500, true);
  await r.run(2000, false);
  assert.deepEqual(r.got.map(x => [x[0], x[1], x[2]]), [['start of a long phrase', true, false], ['', true, true], ['end', false, false]]);
  r.abort();
});

test('a recognition error inside a split utterance is a gap and keeps the call alive', async t => {
  const r = rig(t, ['start', new Error('stt down'), 'end']);
  await r.mic.start();
  await r.run(20100, true);
  await r.run(20100, true);
  await r.run(2500, true);
  await r.run(2000, false);
  assert.deepEqual(r.got.map(x => x[2]), [false, true, false], 'the failed part is reported lost; no failure callback fired (rig fails the test on fail)');
  r.abort();
});

test('the continuation of a split utterance is flagged, and recognition returning after hang-up reaches nobody', async t => {
  let late;
  const r = rig(t, ['head', () => new Promise(res => { late = () => res('tail'); })]);
  await r.mic.start();
  await r.run(20100, true);
  assert.deepEqual(r.got.map(x => x[3]), [false], 'the head is not a continuation');
  await r.run(500, true);
  await r.run(2000, false);
  r.abort();
  const seen = r.got.length;
  late();
  for (let i = 0; i < 10; i++) await new Promise(res => setImmediate(res));
  assert.equal(r.got.length, seen, 'a late result after abort is not delivered');
});

test('joiner drops a tail whose head timed out or was reset and passes the next own phrase once', () => {
  const sent = [], bad = [];
  mock.timers.enable({ apis:['setTimeout'] });
  try {
    const j = utteranceJoiner(x => sent.push(x), 1000, () => bad.push(1));
    j.push('head', true);
    mock.timers.tick(1000);
    assert.equal(bad.length, 1);
    j.push('late tail', false, false, true);
    assert.deepEqual([sent, bad.length], [[], 1], 'late tail after timeout is neither sent nor asked again');
    j.push('own phrase', false);
    assert.deepEqual(sent, ['own phrase']);
    j.push('head', true); j.reset();
    j.push('tail after the end', false, false, true);
    assert.deepEqual([sent.length, bad.length], [1, 1], 'tail after reset is dropped');
    j.push('one more', false);
    assert.deepEqual(sent, ['own phrase', 'one more']);
    j.push('part', true); j.push('end', false, false, true);
    assert.deepEqual(sent.at(-1), 'part end', 'a real continuation still joins');
  } finally { mock.timers.reset(); }
});

test('turning the microphone off right after the last word still recognises and delivers the phrase', async t => {
  const r = rig(t, ['last words before mute']);
  await r.mic.start();
  await r.run(600, true); // speaking, the silence countdown has not even started
  assert.deepEqual(r.got, []);
  const done = r.mic.finish();
  await r.run(300, false); // timers tick while recognition is awaited
  await done;
  assert.deepEqual(r.got, [['last words before mute', false, false, false]]);
  assert.equal(r.calls.length, 1, 'the in-progress recording was uploaded, not dropped');
  assert.deepEqual(r.nothing, []);
});

test('finish waits for a phrase already being recognised and keeps the order', async t => {
  let release;
  const r = rig(t, [() => new Promise(res => { release = () => res('first phrase'); }), 'second phrase']);
  await r.mic.start();
  await r.run(300, true);
  await r.run(1700, false); // natural end: the first phrase is uploaded and pending
  await r.run(300, true);
  const done = r.mic.finish();
  await r.run(200, false);
  assert.deepEqual(r.got, [], 'nothing is lost while the first upload is still running');
  release();
  await r.run(300, false);
  await done;
  assert.deepEqual(r.got.map(x => x[0]), ['first phrase', 'second phrase']);
});

test('an empty recognition result after turning the microphone off is reported, not swallowed', async t => {
  const r = rig(t, ['']);
  await r.mic.start();
  await r.run(600, true);
  const done = r.mic.finish();
  await r.run(300, false);
  await done;
  assert.deepEqual(r.got, [['', false, false, false]].slice(0, 0));
  assert.equal(r.nothing.length, 1);
});

test('a hang-up (abort) still drops everything immediately', async t => {
  const r = rig(t, ['never']);
  await r.mic.start();
  await r.run(600, true);
  r.abort();
  await r.run(300, false);
  assert.deepEqual(r.got, []);
  assert.equal(r.calls.length, 0);
});

test('mobile file picker: an interrupted audio context resumes on return without replacing the stream', async t => {
  const r = rig(t, ['read file']);
  await r.mic.start();
  r.mic.filePicker(true);
  r.context.state = 'interrupted';
  r.context.onstatechange();
  await r.run(1800, false);
  r.mic.filePicker(false);
  assert.equal(r.context.state, 'running');
  await r.run(600, true);
  await r.run(1800, false);
  assert.equal(r.got[0][0], 'read file');
  r.abort();
});
