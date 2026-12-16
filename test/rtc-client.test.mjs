import test from 'node:test';
import assert from 'node:assert/strict';
import { rtcVoice } from '../src/miniapp/web/rtc.js';
import { speech, turnReader } from '../src/miniapp/web/voice.js';

const flush = () => new Promise(resolve => setImmediate(resolve));
function fixture() {
  const calls = [], messages = [], sent = [], spoken = [], listeners = [], drafts = [], lives = [];
  const track = { stop() { this.stopped = true; } };
  const stream = { getTracks:() => [track], getAudioTracks:() => [track] };
  const channel = {
    send(data) { messages.push(JSON.parse(data)); },
    receive(event) { this.onmessage({ data:JSON.stringify(event) }); },
    close() { this.onclose(); },
  };
  const f = { states:[], lives, calls, messages, sent, spoken, listeners, drafts, track, stream, channel };
  const browser = {
    navigator:{ mediaDevices:{ getUserMedia:async () => stream } },
    Audio:class {
      constructor() { f.audio = this; }
      async play() { this.playing = true; }
      pause() { this.playing = false; }
    },
    RTCPeerConnection:class {
      constructor(options) { f.pc = this; this.options = options; this.iceGatheringState = 'gathering'; }
      addTransceiver(...args) { this.transceiver = args; }
      createDataChannel(label) { this.label = label; return channel; }
      async createOffer() { return { type:'offer', sdp:'initial' }; }
      async setLocalDescription(desc) { this.localDescription = desc; }
      async gather() {
        this.localDescription.sdp = 'with candidates';
        this.iceGatheringState = 'complete';
        this.onicegatheringstatechange();
        await flush();
      }
      async setRemoteDescription(desc) { this.remote = desc; }
      close() { this.closed = true; }
    },
    SpeechRecognition:class { start() { (this.draft ? drafts : listeners).push(this); } abort() {} },
    SpeechSynthesisUtterance:class { constructor(text) { this.text = text; } },
    speechSynthesis:{ getVoices:() => [], speak:line => spoken.push(line.text), cancel() {} },
  };
  async function api(path, body) {
    calls.push([path, body]);
    if (body.type === 'offer' && f.pending) return f.pending.promise;
    return { type:'answer', sdp:'remote' };
  }
  const turns = turnReader(() => () => {}, (text, slot) => f.voice.say(text, slot));
  f.update = (text, done = false) => turns.update({ target:'a', turn:'1', text, done }, 'A', 1);
  f.browser = browser;
  f.voice = speech(browser, text => {
    f.voice.interrupt(true); // Same commit point as the panel's send().
    sent.push(text);
  }, message => f.states.push(message), api, turns.interrupt, () => f.hidden, text => lives.push(text));
  f.start = async () => { f.voice.useRtc(true); f.voice.start(); await flush(); };
  return f;
}

test('RTC requires opt-in and posts a single gathered sendrecv offer; remote track plays until stop', async () => {
  const f = fixture();
  const { voice, stream, track, calls, channel } = f;
  voice.start();
  assert.equal(f.pc, undefined);
  voice.stop();
  await f.start();
  assert.deepEqual(f.pc.options, { iceServers:[] });
  assert.deepEqual(f.pc.transceiver, [track, { direction:'sendrecv', streams:[stream] }]);
  assert.equal(f.pc.label, 'voice');
  assert.deepEqual(calls, []);
  await f.pc.gather();
  assert.deepEqual(calls, [['/api/orchestra/rtc', { type:'offer', sdp:'with candidates' }]]);
  assert.deepEqual(f.pc.remote, { type:'answer', sdp:'remote' });
  const remote = {};
  f.pc.ontrack({ track:{ kind:'audio' }, streams:[remote] });
  channel.onopen();
  assert.equal(f.audio.srcObject, remote);
  assert.ok(f.audio.playing);
  voice.stop();
  channel.receive({ type:'transcript', text:'late' });
  assert.deepEqual(f.sent, []);
  assert.ok(track.stopped && f.pc.closed && !f.audio.playing);
  assert.equal(f.audio.srcObject, null);
  assert.deepEqual(calls.slice(1), [['/api/orchestra/rtc/close', {}]]);
});

test('RTC queues until open, mutes locally and remotely, and barge-in silences the rest of the turn', async () => {
  const f = fixture();
  const { voice, channel, messages } = f;
  await f.start();
  voice.configure('', 1.25, 'irina');
  voice.toggleMute();
  assert.equal(f.track.enabled, false);
  f.update('One.');
  assert.deepEqual(messages, []);
  await f.pc.gather();
  channel.onopen();
  channel.receive({ type:'transcript', text:'ignored' });
  voice.toggleMute();
  assert.equal(f.track.enabled, true);
  channel.receive({ type:'speaking' });
  channel.receive({ type:'phase', phase:'thinking' });
  channel.receive({ type:'transcript', text:' question ' });
  channel.receive({ type:'phase', phase:'listening' });
  assert.equal(f.states.at(-1), 'Thinking…');
  channel.receive({ type:'phase', phase:'synthesizing' });
  channel.receive({ type:'phase', phase:'speaking' });
  channel.receive({ type:'phase', phase:'listening' });
  assert.deepEqual(f.states.slice(-3), ['Synthesizing…','Speaking…','Listening…']);
  f.update('One. Two.', true);
  assert.deepEqual(f.sent, ['question']);
  assert.deepEqual(messages, [
    { type:'barge', enabled:true },
    { type:'mute', muted:true }, { type:'say', text:'A. One.', rate:1.25, voice:'irina', id:1 },
    { type:'mute', muted:false }, { type:'interrupt' },
  ]);
  assert.deepEqual(f.spoken, []);
  voice.stop();
});

test('provisional voice activity pauses only the UI and keeps the turn readable', async () => {
  const f = fixture();
  await f.start();
  await f.pc.gather();
  f.channel.onopen();
  f.update('One.');
  f.channel.receive({type:'speaking'});
  assert.equal(f.states.at(-1), 'Paused…');
  assert.ok(!f.voice.paused && !f.track.stopped);
  f.channel.receive({type:'phase', phase:'recognizing'});
  f.channel.receive({type:'transcript', text:' '});
  f.channel.receive({type:'phase', phase:'speaking'});
  f.update('One. Two.', true);
  assert.deepEqual(f.states.slice(-2), ['Recognizing…', 'Speaking…']);
  assert.deepEqual(f.sent, []);
  assert.deepEqual(f.messages.map(m => m.type), ['barge','say','say']);
  f.voice.stop();
});

test('the microphone is never deaf during playback: barge-in stays on, manual interrupt and muted status still work', async () => {
  const f = fixture();
  f.voice.barge(false);
  await f.start();
  await f.pc.gather();
  f.channel.onopen();
  f.voice.interrupt();
  f.voice.barge(true);
  assert.deepEqual(f.messages, [{type:'barge',enabled:true},{type:'interrupt'},{type:'barge',enabled:true}]);
  f.voice.toggleMute();
  f.channel.receive({type:'phase',phase:'speaking'});
  f.channel.receive({type:'phase',phase:'unknown'});
  assert.equal(f.states.at(-1), 'Speaking…');
  f.channel.receive({type:'phase',phase:'listening'});
  assert.equal(f.states.at(-1), 'Microphone is off');
  f.voice.stop();
});

test('clean before mobile chunking, with the same speech on the data channel and browser fallback', async t => {
  const f=fixture();
  t.after(()=>f.voice.stop());
  await f.start();
  await f.pc.gather();
  f.channel.onopen();
  const raw='🎤 '+ 'long request? '.repeat(20)+'\n**Answer:** [done](https://example.invalid).';
  f.voice.say('🎤 No answer.');
  f.voice.say(raw);
  assert.deepEqual(f.messages.filter(m=>m.type==='say').map(m=>m.text),['Answer: done.']);
  f.channel.receive({type:'error'});
  f.voice.say('[QUIET]');
  f.voice.say(raw);
  assert.deepEqual(f.spoken,['Answer: done.']);
});

test('channel error switches to legacy speech without replaying SSE or polling prefixes', async () => {
  const f = fixture();
  await f.start();
  await f.pc.gather();
  f.channel.onopen();
  f.update('One.');
  f.channel.receive({ type:'error' });
  assert.ok(f.track.stopped && !f.voice.rtcEnabled && f.voice.fallback);
  assert.match(f.states.at(-1), /^Simplified mode/);
  assert.equal(f.listeners.length, 1);
  f.update('One. Two.', true);
  f.update('One. Two.', true);
  assert.deepEqual(f.spoken, ['Two.']);
  f.voice.stop();
});

test('handshake timeout releases capture and drains only unsent phrases via legacy synthesis', async t => {
  t.mock.timers.enable({ apis:['setTimeout'] });
  const f = fixture();
  await f.start();
  f.update('One.');
  t.mock.timers.tick(12500);
  assert.ok(f.pc.closed && f.track.stopped);
  assert.deepEqual(f.spoken, ['A. One.']);
  assert.equal(f.listeners.length, 1);
  f.voice.stop();
});

test('pause while waiting for permission releases late audio without signalling or fallback', async () => {
  const f = fixture();
  const pending = Promise.withResolvers();
  f.browser.navigator.mediaDevices.getUserMedia = () => pending.promise;
  await f.start();
  f.hidden = true;
  f.voice.pause();
  pending.resolve(f.stream);
  await flush();
  assert.ok(f.track.stopped && f.voice.paused);
  assert.equal(f.pc, undefined);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.listeners, []);
});


test('409 or malformed answer never closes another client’s session', async () => {
  for (const conflict of [true, false]) {
    const f = fixture();
    f.pending = Promise.withResolvers();
    await f.start();
    await f.pc.gather();
    if (conflict) f.pending.reject(Error('409'));
    else f.pending.resolve({ type:'answer', sdp:'' });
    await flush();
    assert.ok(f.pc.closed && f.track.stopped);
    assert.equal(f.calls.length, 1);
    assert.equal(f.listeners.length, 1);
    f.voice.stop();
  }
});

test('stop during offer closes remote only after late successful answer', async () => {
  const f = fixture();
  f.pending = Promise.withResolvers();
  await f.start();
  await f.pc.gather();
  f.voice.stop();
  assert.ok(f.pc.closed && f.track.stopped);
  assert.equal(f.calls.length, 1);
  f.pending.resolve({ type:'answer', sdp:'remote' });
  await flush();
  assert.deepEqual(f.calls.slice(1), [['/api/orchestra/rtc/close', {}]]);
  assert.equal(f.pc.remote, undefined);
  assert.deepEqual(f.listeners, []);
});

test('permission pending, temporary device mute and ICE recovery do not lie about capture', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const f = fixture();
  await f.start();
  assert.equal(f.voice.listening,false);
  assert.equal(f.states.at(-1),'Connecting WebRTC…');
  f.voice.toggleMute(); f.voice.toggleMute();
  assert.equal(f.voice.listening,false);
  await f.pc.gather();
  f.channel.onopen();
  assert.equal(f.voice.listening,true);
  f.track.muted = true;
  f.track.onmute();
  assert.equal(f.voice.listening,false);
  f.channel.receive({type:'phase',phase:'listening'});
  assert.match(f.states.at(-1),/paused/);
  f.track.muted = false;
  f.track.onunmute();
  f.pc.iceConnectionState = 'disconnected';
  f.pc.oniceconnectionstatechange();
  assert.match(f.states.at(-1),/Restoring/);
  assert.equal(f.voice.listening,false);
  t.mock.timers.tick(2500);
  f.pc.iceConnectionState = 'connected';
  f.pc.oniceconnectionstatechange();
  t.mock.timers.tick(9000);
  assert.equal(f.voice.listening,true);
  assert.equal(f.states.at(-1),'Listening…');
  assert.equal(f.calls.length,1);
  f.voice.stop();
});

test('track or transport loss reconnects on its own with backoff; only repeated failure waits for a manual Resume', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  for (const event of ['ended','muted','ice','channel']) {
    const f = fixture();
    await f.start(); await f.pc.gather(); f.channel.onopen();
    const old = f.pc;
    if (event === 'ended') f.track.onended();
    if (event === 'muted') { f.track.muted = true; f.track.onmute(); }
    if (event === 'ice') { old.connectionState='disconnected'; old.onconnectionstatechange(); }
    if (event === 'channel') f.channel.onclose();
    t.mock.timers.tick(6000);   // detection (muted: 6 s)
    t.mock.timers.tick(1000);   // the first retry delay
    assert.ok(old.closed && f.track.stopped, 'the lost session is released');
    assert.ok(!f.voice.paused, 'never paused by the app');
    await flush();
    assert.notEqual(f.pc, old, `${event}: a new session was started without a manual tap (${f.states.at(-1)})`);
    f.track.muted = false; f.track.stopped = false;
    await f.pc.gather(); f.channel.onopen();
    assert.ok(f.voice.listening && !f.voice.paused);
    f.voice.stop();
  }
});

test('repeated loss gives up after five attempts and waits for Resume; a good connection resets the counter', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const f = fixture();
  await f.start(); await f.pc.gather(); f.channel.onopen();
  for (let i = 0; i < 5; i++) {
    f.track.onended();
    t.mock.timers.tick(1000 * 2 ** i); await flush();
    assert.ok(!f.voice.paused, `attempt ${i + 1} reconnects`);
    f.pc.iceGatheringState = 'complete';
  }
  f.track.onended();
  assert.ok(f.voice.paused, 'sixth failure in a row stops reconnecting');
  f.voice.start(); await flush(); await f.pc.gather(); f.channel.onopen();
  assert.ok(f.voice.listening);
  f.voice.stop();
});

test('permission deadline releases a late track; late answer closes only its own RTC id', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const f = fixture(), grant = Promise.withResolvers();
  f.browser.navigator.mediaDevices.getUserMedia = () => grant.promise;
  await f.start();
  t.mock.timers.tick(31000);
  assert.ok(f.voice.paused && !f.voice.listening);
  grant.resolve(f.stream); await flush();
  assert.ok(f.track.stopped && !f.calls.length);
  f.voice.stop();
  const g = fixture();
  g.pending = Promise.withResolvers();
  await g.start(); await g.pc.gather(); g.voice.stop();
  g.pending.resolve({type:'answer',sdp:'late',rtcId:'previous'}); await flush();
  assert.deepEqual(g.calls.at(-1), ['/api/orchestra/rtc/close',{rtcId:'previous'}]);
});

test('Fish requires availability and respects saved Piper voices', () => {
  for (const saved of [undefined, 'fish']) {
    assert.equal(rtcVoice(saved, true), 'fish');
    assert.equal(rtcVoice(saved, false), 'dmitri');
  }
  for (const saved of ['irina', 'dmitri']) assert.equal(rtcVoice(saved, true), saved);
});

test('Fish voice reaches offer, radio and speech with live speed changes', async () => {
  const f = fixture(), targets = ['orchestrator'];
  f.voice.configure('', 1, 'fish');
  f.voice.radio(true, targets);
  await f.start();
  await f.pc.gather();
  assert.equal(f.calls[0][1].voice, 'fish');
  f.channel.onopen();
  f.voice.configure('', 1.5, 'fish');
  f.voice.say('Hello');
  assert.deepEqual(f.messages, [
    {type:'barge', enabled:true},
    {type:'radio', enabled:true, targets, rate:1, voice:'fish'},
    {type:'radio', enabled:true, targets, rate:1.5, voice:'fish'},
    {type:'say', text:'Hello', rate:1.5, voice:'fish', id:1},
  ]);
  f.voice.stop();
});

test('radio handshake requires a solo orchestrator call and follows live playback settings', async () => {
  const f = fixture();
  const targets = ['orchestrator'];
  f.voice.radio(true, targets);
  await f.start();
  await f.pc.gather();
  f.voice.configure('', 1.25, 'irina');
  assert.deepEqual(f.messages, []);
  f.channel.onopen();
  f.voice.configure('', 1, 'dmitri');
  f.voice.radio(false, targets);
  f.voice.radio(true, ['other']);
  f.voice.radio(true, [...targets, 'other']);
  assert.deepEqual(f.messages[1], {type:'radio', enabled:true, targets, rate:1.25, voice:'irina'});
  assert.deepEqual(f.messages[2], {type:'radio', enabled:true, targets, rate:1, voice:'dmitri'});
  assert.deepEqual(f.messages.slice(3).map(m => m.enabled), [false, false, false]);
  f.voice.stop();
});

test('automatic WebRTC turns remain visible but silent across stream, polling and fallback', () => {
  const rows = [], spoken = [];
  let rtc = true;
  const turns = turnReader(() => text => rows.push(text), text => spoken.push(text), () => false, () => rtc);
  const event = {target:'orchestrator', turn:'1', text:'News.', silentVoice:true};
  turns.update(event, 'A');
  rtc = false;
  turns.update({...event, text:'News. More.', done:true}, 'A');
  rtc = true;
  turns.update({...event, turn:'2', done:true}, 'A');
  turns.update({...event, turn:'2'}, 'A');
  assert.deepEqual(rows, ['News.', 'News. More.', 'News.']);
  assert.deepEqual(spoken, []);
  turns.update({...event, turn:'3', silentVoice:false, done:true}, 'A');
  rtc = false;
  turns.update({...event, turn:'4', done:true}, 'A');
  turns.update({...event, turn:'5', text:'[QUIET]', done:true}, 'A');
  assert.deepEqual(spoken, ['News.', 'News.']);
});

test('server phrase events reach the karaoke with the id the client sent', async () => {
  const f = fixture();
  const seen = [];
  const k = { plan: () => ({}), start() {}, boundary() {}, end() {}, phase() {}, stop() {}, forget() {},
    sent: (seg, rate, id) => seen.push(['sent', id]), chunk: (id, event) => seen.push(['chunk', id, event.ms]) };
  f.voice = speech(f.browser, () => {}, message => f.states.push(message), async () => ({ type:'answer', sdp:'remote' }), undefined, () => f.hidden, undefined, k);
  await f.start();
  await f.pc.gather();
  f.channel.onopen();
  f.voice.say('First.', 0, { row:{}, from:0, to:6, lead:0 });
  f.voice.say('Second.', 0, { row:{}, from:6, to:13, lead:0 });
  f.channel.receive({ type:'phrase', index:2, ms:900, from:0, to:7, chars:7, more:false });
  f.channel.receive({ type:'phrase', index:'x', ms:900 }); // malformed: dropped
  f.channel.receive({ type:'phrase', index:1, ms:'bad' });
  assert.deepEqual(f.messages.filter(m => m.type === 'say').map(m => m.id), [1, 2]);
  assert.deepEqual(seen, [['sent', 1], ['sent', 2], ['chunk', 2, 900]]);
  f.voice.stop();
});

test('microphone off stops the live draft recognizer, late results are not painted, unmute resumes it', async () => {
  const f = fixture();
  await f.start();
  await f.pc.gather();
  f.channel.onopen();
  assert.equal(f.drafts.length, 1);
  const [draft] = f.drafts;
  const hear = text => draft.onresult({ resultIndex:0, results:[{ 0:{ transcript:text }, isFinal:false }] });
  hear('hello there');
  assert.equal(f.lives.at(-1), 'hello there');
  f.voice.toggleMute();
  assert.equal(f.voice.muted, true);
  assert.equal(f.lives.at(-1), '', 'the painted draft is cleared');
  const before = f.lives.length;
  hear('the bot is speaking now'); // a late event of the aborted recognizer
  assert.equal(f.lives.length, before);
  draft.onend?.();
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.equal(f.drafts.length, 1, 'no new recognizer while muted');
  f.voice.toggleMute();
  assert.equal(f.drafts.length, 2, 'unmute resumes the draft');
});
