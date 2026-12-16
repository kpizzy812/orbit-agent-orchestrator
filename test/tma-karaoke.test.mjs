import test from 'node:test';
import assert from 'node:assert/strict';
import { createKaraoke } from '../src/miniapp/web/karaoke.js';
import { speech, turnReader, karaokeRow } from '../src/miniapp/web/voice.js';

function rig(options = {}) {
  let clock = 0, ticks = [], timers = [];
  const k = createKaraoke({ now: () => clock, every: fn => { ticks.push(fn); return () => { ticks = ticks.filter(f => f !== fn); }; },
    later: (fn, ms) => timers.push({ fn, at: clock + ms }), ...options });
  const advance = ms => { for (let i = 0; i < ms / 50; i++) { clock += 50; ticks.slice().forEach(f => f()); } for (const t of timers.filter(t => t.at <= clock)) t.fn(); timers = timers.filter(t => t.at > clock); };
  const row = { frames: [], karaoke(frame) { this.frames.push(frame); } };
  const last = () => row.frames.at(-1);
  return { k, row, advance, last };
}

test('exact word boundaries from the speech engine drive the position', () => {
  const { k, row, last, advance } = rig();
  const seg = k.plan(row, 10, 50, { len: 40 });
  k.start(seg, 1);
  assert.equal(last().pos, 10);
  k.boundary(seg, 20);
  assert.equal(last().pos, 30);
  advance(500); // exact mode: no estimate overrides the engine
  assert.equal(last().pos, 30);
  k.end(seg);
  assert.equal(last().pos, 50);
});

test('without boundaries the position is estimated from length and elapsed time, never past the end', () => {
  const { k, row, last, advance } = rig({ cps: 10 });
  const seg = k.plan(row, 0, 100, { len: 100 });
  k.start(seg, 1);
  advance(5000); // 100 chars at 10 cps = 10 s
  assert.ok(Math.abs(last().pos - 50) <= 3, String(last().pos));
  advance(30000);
  assert.ok(last().pos <= 97);
  k.end(seg);
  assert.equal(last().pos, 100);
});

test('the speed rate scales the estimate and a finished phrase calibrates it', () => {
  const { k, row, last, advance } = rig({ cps: 10 });
  const seg = k.plan(row, 0, 100, { len: 100, rate: 2 });
  k.start(seg, 2);
  advance(2500); // twice as fast: 5 s total, so half way
  assert.ok(Math.abs(last().pos - 50) <= 3);
  advance(2500);
  k.end(seg); // really took 5 s at rate 2 -> 10 cps at rate 1 stays
  assert.ok(Math.abs(k.speed - 10) < 1.5);
  const slow = k.plan(row, 100, 200, { len: 100 });
  k.start(slow, 1);
  advance(20000);
  k.end(slow); // really 5 cps: the estimate moves towards it
  assert.ok(k.speed < 9);
});

test('word timings win over boundaries and estimates', () => {
  const { k, row, last, advance } = rig();
  const seg = k.plan(row, 0, 30, { len: 30 });
  k.words(seg, [{ at: 0, from: 0 }, { at: 400, from: 10 }, { at: 900, from: 20 }]);
  k.start(seg, 1);
  advance(450);
  assert.equal(last().pos, 10);
  advance(500);
  assert.equal(last().pos, 20);
});

test('the announcement prefix is not part of the text span', () => {
  const { k, row, last } = rig();
  const seg = k.plan(row, 0, 20, { len: 30, lead: 10 }); // "Name. " style lead, 20 spoken chars
  k.start(seg, 1);
  k.boundary(seg, 10); // the first spoken word of the text
  assert.equal(last().pos, 0);
  k.boundary(seg, 20);
  assert.equal(last().pos, 10);
});

test('WebRTC: the clock starts with the speaking phase, follows phrases in order and clears when speaking ends', () => {
  const { k, row, last, advance } = rig({ cps: 10 });
  const a = k.plan(row, 0, 50, { len: 50 }), b = k.plan(row, 50, 100, { len: 50 });
  k.sent(a, 1); k.sent(b, 1);
  advance(3000); // synthesizing: nothing moves yet
  assert.equal(row.frames.length, 0);
  k.phase('speaking');
  advance(2000);
  assert.ok(last().pos > 15 && last().pos < 25, String(last().pos)); // 2 s of a 5 s phrase
  advance(4000); // 6 s in: second phrase
  assert.ok(last().from === 50 && last().pos >= 50 && last().pos < 60, JSON.stringify(last()));
  k.phase('paused'); // the owner starts talking: freeze
  const frozen = last().pos;
  advance(3000);
  assert.equal(last().pos, frozen);
  k.phase('speaking');
  k.phase('listening'); // done
  advance(800);
  assert.equal(last(), null);
});

test('stop (interruption) clears everything, including phrases that never started', () => {
  const { k, row, last, advance } = rig();
  const a = k.plan(row, 0, 10), b = k.plan(row, 10, 20);
  k.start(a, 1);
  advance(100);
  k.stop();
  advance(800);
  assert.equal(last(), null);
  k.end(b); // late callbacks are harmless
});

test('turnReader reports the row and the span of every spoken phrase', () => {
  const spoken = [];
  const reader = turnReader(() => Object.assign(() => {}, { id: 'row' }), (text, slot, range) => spoken.push([text, range]), () => true);
  reader.update({ target: 'a', turn: 1, text: 'First sentence here. Second one follows.', done: true }, 'Orchestrator', 0);
  assert.equal(spoken.length, 2);
  const [[t1, r1], [t2, r2]] = spoken;
  assert.match(t1, /^Orchestrator\. First sentence here\.$/);
  assert.deepEqual([r1.from, r1.to, r1.lead], [0, 20, 14]);
  assert.equal('First sentence here. Second one follows.'.slice(r2.from, r2.to), 'Second one follows.');
  assert.equal(r2.lead, 0);
  assert.equal(r1.row, r2.row);
});

test('speech: local engine boundaries move the highlight and the end clears it', () => {
  const frames = [], spoken = [];
  const synth = { speak: line => spoken.push(line), getVoices: () => [], cancel() {} };
  const browser = { SpeechRecognition: class { start() {} abort() {} stop() {} }, speechSynthesis: synth, SpeechSynthesisUtterance: class { constructor(text) { this.text = text; } } };
  const k = createKaraoke({ every: () => () => {}, later: fn => fn() });
  const voice = speech(browser, () => {}, () => {}, undefined, undefined, undefined, undefined, k);
  voice.start();
  const row = { karaoke: f => frames.push(f) };
  voice.say('Hello big world today.', 0, { row, from: 0, to: 22, lead: 0 });
  assert.equal(spoken.length, 1);
  spoken[0].onstart();
  spoken[0].onboundary({ charIndex: 6, name: 'word' });
  assert.deepEqual([frames.at(-1).pos, frames.at(-1).from, frames.at(-1).to], [6, 0, 22]);
  spoken[0].onboundary({ charIndex: 0, name: 'sentence' }); // sentence marks are ignored
  assert.equal(frames.at(-1).pos, 6);
  spoken[0].onend();
  assert.equal(frames.at(-1), null);
});

test('speech: a long phrase is split into parts whose spans tile the original span', () => {
  const planned = [];
  const k = { plan: (row, from, to) => { planned.push([from, to]); return {}; }, start() {}, boundary() {}, end() {}, sent() {}, phase() {}, stop() {} };
  const browser = { SpeechRecognition: class { start() {} abort() {} stop() {} }, speechSynthesis: { speak() {}, getVoices: () => [], cancel() {} }, SpeechSynthesisUtterance: class {} };
  const voice = speech(browser, () => {}, () => {}, undefined, undefined, undefined, undefined, k);
  voice.start();
  const text = Array.from({ length: 70 }, (_, i) => `word${i}`).join(' ');
  voice.say(text, 0, { row: {}, from: 100, to: 100 + text.length, lead: 0 });
  assert.ok(planned.length >= 2);
  assert.equal(planned[0][0], 100);
  assert.equal(planned.at(-1)[1], 100 + text.length);
  for (let i = 1; i < planned.length; i++) assert.equal(planned[i][0], planned[i - 1][1]);
});

// Minimal DOM: enough for the row view.
function dom() {
  const doc = { createElement: tag => new Node(tag) };
  class Node {
    constructor(tag) { this.tag = tag; this.children = []; this.classes = new Set(); this.ownerDocument = doc; this.classList = { toggle: (c, on) => on ? this.classes.add(c) : this.classes.delete(c) }; }
    append(...items) { this.children.push(...items); }
    replaceChildren() { this.children = []; }
    set textContent(v) { this.children = [String(v)]; this._text = String(v); }
    get textContent() { return this.children.map(c => typeof c === 'string' ? c : c.textContent).join(''); }
    getBoundingClientRect() { return { top: 0, bottom: 0, height: 100 }; }
  }
  return Node;
}

test('row view: words glow, spoken ones are muted, the phrase is tinted, text is unchanged, clearing restores plain text', () => {
  const Node = dom();
  const body = new Node('div');
  const scroller = Object.assign(new Node('div'), { addEventListener() {}, scrollBy() {} });
  const row = karaokeRow(body, scroller);
  row.set('alpha beta gamma delta');
  assert.equal(body.textContent, 'alpha beta gamma delta');
  assert.equal(body.children.length, 1); // plain text outside karaoke
  row.karaoke({ pos: 6, from: 0, to: 22 });
  const spans = body.children.filter(c => typeof c !== 'string');
  assert.deepEqual(spans.map(s => [...s.classes].sort().join('+')), ['k-done', 'k-now', 'k-phrase', 'k-phrase']);
  assert.equal(body.textContent, 'alpha beta gamma delta');
  row.set('alpha beta gamma delta epsilon'); // streaming continues while followed
  assert.equal(body.textContent, 'alpha beta gamma delta epsilon');
  assert.equal(body.children.filter(c => typeof c !== 'string').length, 5);
  row.karaoke(null);
  assert.equal(row.active, false);
  assert.equal(body.children.length, 1);
});

test('WebRTC phrase events anchor each phrase: exact start and duration, words inside still estimated', () => {
  const { k, row, last, advance } = rig({ cps: 5 }); // a deliberately wrong speed: the event must win
  const a = k.plan(row, 0, 50, { len: 50 }), b = k.plan(row, 50, 100, { len: 50 });
  k.sent(a, 1, 1); k.sent(b, 1, 2);
  advance(4000); // synthesizing
  k.chunk(1, { ms: 2000, from: 0, to: 50, chars: 50 }); // no speaking phase needed to start
  advance(1000);
  assert.ok(Math.abs(last().pos - 25) < 2, String(last().pos)); // half of a 2 s phrase
  advance(3000); // the phrase is over: hold at its end, never run into the next one
  assert.ok(last().pos > 45 && last().pos <= 50 && last().from === 0, JSON.stringify(last()));
  k.chunk(2, { ms: 1000, from: 0, to: 50, chars: 50 });
  assert.equal(a.closed, true); // starting the next phrase closes the previous one
  advance(500);
  assert.ok(last().from === 50 && Math.abs(last().pos - 75) < 2, JSON.stringify(last()));
  k.phase('listening');
  advance(800);
  assert.equal(last(), null);
});

test('WebRTC phrase events: chunks of one long phrase cover consecutive parts; pause freezes; unknown ids are ignored', () => {
  const { k, row, last, advance } = rig();
  const seg = k.plan(row, 0, 100, { len: 100 });
  k.sent(seg, 1, 7);
  k.chunk(99, { ms: 1000, from: 0, to: 10, chars: 10 }); // not ours
  assert.equal(row.frames.length, 0);
  k.chunk(7, { ms: 1000, from: 0, to: 50, chars: 100 });
  advance(500);
  assert.ok(Math.abs(last().pos - 25) < 2, String(last().pos));
  k.phase('paused');
  advance(2000);
  const frozen = last().pos;
  k.phase('speaking');
  advance(500);
  assert.ok(last().pos > frozen, 'resumes after the pause');
  k.chunk(7, { ms: 1000, from: 50, to: 100, chars: 100 }); // second chunk of the same phrase
  assert.equal(seg.closed, false);
  advance(500);
  assert.ok(Math.abs(last().pos - 75) < 2, String(last().pos));
});

test('WebRTC phrase events with an announcement prefix map spoken offsets to the row text', () => {
  const { k, row, last, advance } = rig();
  const seg = k.plan(row, 0, 20, { len: 30, lead: 10 });
  k.sent(seg, 1, 1);
  k.chunk(1, { ms: 1000, from: 0, to: 30, chars: 30 });
  advance(50);
  assert.equal(last().pos, 0); // the announcement is still being read
  advance(1000);
  assert.ok(last().pos > 18, String(last().pos));
});
