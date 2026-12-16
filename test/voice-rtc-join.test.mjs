import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createRtc } from '../src/voice/voice-rtc.mjs';

const offer = {type:'offer',sdp:'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n'};
const tick = () => new Promise(r => setTimeout(r, 15));
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r)); };

async function call(t, texts) {
  let child;
  const rtc = createRtc({python:process.execPath, espeak:process.execPath, transcribe:async () => ({text:texts.shift()}),
    launch() { child = Object.assign(new EventEmitter(), {stdin:new PassThrough(), stdout:new PassThrough()}); return child; }});
  t.after(() => rtc.close());
  const answer = rtc.offer('owner', offer, () => true);
  child.stdout.write(JSON.stringify({type:'answer', sdp:'x'})+'\n');
  await answer;
  child.stdin.read();
  const out = [];
  child.stdin.on('data', d => { for (const l of String(d).split('\n').filter(Boolean)) out.push(JSON.parse(l)); });
  const speech = (id, more) => child.stdout.write(JSON.stringify({type:'speech', id, audio:Buffer.from('x').toString('base64'), ...(more ? {more:true} : {})})+'\n');
  const release = () => child.stdout.write(JSON.stringify({type:'release'})+'\n');
  return { rtc, speech, release, transcripts:() => out.filter(m => m.type === 'transcript') };
}

test('parts cut by the hard limit become one transcript, in order, with no lost words', async t => {
  const c = await call(t, ['one two three', 'four five', 'six seven']);
  c.speech('1', true); await tick();
  assert.deepEqual(c.transcripts(), [], 'nothing is answered mid-utterance');
  c.speech('2', true); await tick();
  assert.deepEqual(c.transcripts().map(m => [m.id, m.text]), [['1', '']]);
  c.speech('3'); await tick();
  assert.deepEqual(c.transcripts().map(m => [m.id, m.text]), [['1', ''], ['2', ''], ['3', 'one two three four five six seven']]);
  assert.equal(c.rtc.claim('owner', 'one two three four five six seven') !== undefined, true);
});

test('a short utterance is answered at once; release flushes a held part; calls stay separate', async t => {
  const c = await call(t, ['short', 'long part', 'another line']);
  c.speech('1'); await tick();
  assert.deepEqual(c.transcripts().map(m => m.text), ['short']);
  c.speech('2', true); await tick();
  c.release(); await tick();
  assert.deepEqual(c.transcripts().at(-1), {type:'transcript', id:'2', text:'long part'});
  c.speech('3'); await tick();
  assert.equal(c.transcripts().at(-1).text, 'another line', 'a finished utterance is never merged into the next one');
});

async function strictCall(t, texts) {
  let child;
  const rtc = createRtc({python:process.execPath, espeak:process.execPath,
    transcribe:async () => { let x = texts.shift(); if (typeof x === 'function') x = await x(); if (x instanceof Error) throw x; return {text:x}; },
    launch() { child = Object.assign(new EventEmitter(), {stdin:new PassThrough(), stdout:new PassThrough()}); return child; }});
  t.after(() => rtc.close());
  const answer = rtc.offer('owner', offer, () => true);
  child.stdout.write(JSON.stringify({type:'answer', sdp:'x'})+'\n');
  await answer;
  child.stdin.read();
  const out = [];
  child.stdin.on('data', d => { for (const l of String(d).split('\n').filter(Boolean)) out.push(JSON.parse(l)); });
  const speech = (id, more, extra = {}) => child.stdout.write(JSON.stringify({type:'speech', id, audio:Buffer.from('x').toString('base64'), ...(more ? {more:true} : {}), ...extra})+'\n');
  const release = () => child.stdout.write(JSON.stringify({type:'release'})+'\n');
  return { rtc, speech, release, out, texts:() => out.filter(m => m.type === 'transcript' && m.text).map(m => m.text),
    repeats:() => out.filter(m => m.type === 'private').length };
}

test('an empty or failed middle part never sends the rest as a request; one repeat request is spoken', async t => {
  for (const middle of ['', new Error('stt')]) {
    const c = await strictCall(t, ['start', middle, 'end']);
    c.speech('1', true); c.speech('2', true); c.speech('3'); await tick(); await tick();
    assert.deepEqual(c.texts(), [], 'no partial text reaches the dialog');
    assert.equal(c.repeats(), 1, 'exactly one request to repeat');
    assert.ok(c.out.filter(m => m.type === 'transcript').every(m => m.text === ''), 'every id is settled empty');
    assert.ok(!c.out.some(m => m.type === 'error'), 'the call keeps running');
  }
});

test('a lost first part and a failed final part are rejected once', async t => {
  let c = await strictCall(t, ['', 'tail']);
  c.speech('1', true); c.speech('2'); await tick(); await tick();
  assert.deepEqual([c.texts(), c.repeats()], [[], 1], 'tail of an utterance whose start was lost');
  c = await strictCall(t, ['start', new Error('stt')]);
  c.speech('1', true); c.speech('2'); await tick(); await tick();
  assert.deepEqual([c.texts(), c.repeats()], [[], 1], 'failed final part');
});

test('a continuation that never arrives is rejected, not sent as a request', async t => {
  t.after(() => mock.timers.reset());
  const c = await strictCall(t, ['start']);
  mock.timers.enable({ apis:['setTimeout'] });
  c.speech('1', true); await settle();
  mock.timers.tick(20000); await settle();
  mock.timers.reset();
  assert.deepEqual([c.texts(), c.repeats()], [[], 1], 'continuation never arrived');
});

test('short phrases stay fast, a release still sends a complete utterance, hang-up drops held parts', async t => {
  t.after(() => mock.timers.reset());
  const c = await strictCall(t, ['short', 'start', 'other']);
  c.speech('1'); await tick();
  assert.deepEqual(c.texts(), ['short']);
  c.speech('2', true); await tick(); c.release(); await tick();
  assert.deepEqual(c.texts(), ['short', 'start'], 'user stopped exactly at the limit: complete');
  assert.equal(c.repeats(), 0);
  c.speech('3', true); await tick();
  c.rtc.close();
  await tick();
  mock.timers.enable({ apis:['setTimeout'] });
  mock.timers.tick(30000);
  mock.timers.reset();
  await tick();
  assert.deepEqual(c.texts(), ['short', 'start'], 'nothing is sent after the call ends');
  assert.equal(c.repeats(), 0);
});

test('a late tail after a timeout rejection is dropped; the next independent phrase passes exactly once', async t => {
  t.after(() => mock.timers.reset());
  const c = await strictCall(t, ['start', 'new request']);
  mock.timers.enable({ apis:['setTimeout'] });
  c.speech('1', true); await settle();
  mock.timers.tick(20000); await settle();
  assert.deepEqual([c.texts(), c.repeats()], [[], 1]);
  c.speech('2', false, {cont:true}); await settle();
  assert.deepEqual([c.texts(), c.repeats()], [[], 1], 'the late tail is not a request and is not asked for again');
  c.speech('3'); await settle();
  assert.deepEqual([c.texts(), c.repeats()], [['new request'], 1], 'the next own phrase goes through once');
  assert.equal(c.out.filter(m => m.type === 'transcript' && m.id === '2').length, 1, 'the tail id is settled once, empty');
});

test('a tail whose head was lost or classified as interruption never acts, even when recognition fails', async t => {
  const c = await strictCall(t, ['own question']);
  c.speech('1', false, {cont:true}); await tick();
  c.speech('2', false, {cont:true, interrupted:true}); await tick();
  c.speech('3'); await tick();
  assert.deepEqual([c.texts(), c.repeats()], [['own question'], 0]);
  assert.ok(!c.out.some(m => m.type === 'error'));
});

test('recognition that returns after the call ended sends nothing', async t => {
  let release;
  const c = await strictCall(t, [() => new Promise(r => { release = () => r('late text'); }), () => new Promise(r => { release = () => r('late tail'); })]);
  c.speech('1'); await tick();
  c.rtc.close(); await tick();
  const before = c.out.length;
  release(); await tick(); await tick();
  assert.deepEqual([c.texts(), c.repeats(), c.out.length], [[], 0, before]);
  // Same for a held head whose continuation is recognized after hang-up.
  const d = await strictCall(t, ['head', () => new Promise(r => { release = () => r('tail'); })]);
  d.speech('1', true); await tick();
  d.speech('2', false, {cont:true}); await tick();
  d.rtc.close(); await tick();
  const mark = d.out.length;
  release(); await tick(); await tick();
  assert.deepEqual([d.texts(), d.repeats(), d.out.length], [[], 0, mark]);
});

test('a failure while handling one utterance drops that utterance only; the call and the microphone stay up', async t => {
  let child, calls = 0; const logs = [];
  const rtc = createRtc({python:process.execPath, espeak:process.execPath, transcribe:async () => ({text:'phrase'}), log:l => logs.push(l),
    handleVoice:async () => { if (++calls === 1) throw new Error('private details must not be logged'); return null; },
    launch() { child = Object.assign(new EventEmitter(), {stdin:new PassThrough(), stdout:new PassThrough()}); return child; }});
  t.after(() => rtc.close());
  const answer = rtc.offer('owner', offer, () => true);
  child.stdout.write(JSON.stringify({type:'answer', sdp:'x'})+'\n');
  await answer;
  child.stdin.read();
  const out = [];
  child.stdin.on('data', d => { for (const l of String(d).split('\n').filter(Boolean)) out.push(JSON.parse(l)); });
  const speech = id => child.stdout.write(JSON.stringify({type:'speech', id, audio:Buffer.from('x').toString('base64')})+'\n');
  speech('1'); await tick(); speech('2'); await tick();
  assert.ok(!out.some(m => m.type === 'error'), 'no call-ending error');
  assert.deepEqual(out.filter(m => m.type === 'transcript').map(m => [m.id, m.text]), [['1', ''], ['2', 'phrase']]);
  assert.equal(logs.length, 1);
  assert.doesNotMatch(logs[0], /private details/);
});
