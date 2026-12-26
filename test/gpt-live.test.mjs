import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import path from 'node:path';
import { LIVE_VOICES, createLive, liveConfig, liveInstructions, liveUsageLines, sessionCost, validVoiceName } from '../src/voice/voice-live.mjs';
import { createTmaServer } from '../src/miniapp/tma-server.mjs';
import { liveClient, liveRows, liveTranscript, screenShareSupported } from '../src/miniapp/web/live.js';
import { speech } from '../src/miniapp/web/voice.js';

const OFFER = `v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n`;
const ANSWER = `v=0\r\no=- 3 4 IN IP4 203.0.113.9\r\ns=-\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n`;

function clock(start = Date.UTC(2026, 11, 19, 10, 0, 0)) {
  let at = start;
  const now = () => at;
  now.advance = ms => { at += ms; };
  return now;
}

function setup(t, { env = { OPENAI_LIVE_API_KEY: 'fake-live-key-123' }, reply, brain, now = clock(), state = { usage: {} } } = {}) {
  const calls = [], saved = [], logs = [];
  const fetch = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    if (reply) return reply(url, init);
    return { ok: true, status: 201, json: async () => ({ session: { id: 'live_123' }, transport: { type: 'webrtc', sdp: ANSWER } }) };
  };
  const asked = [];
  const live = createLive({
    config: liveConfig(env), fetch, state, save: () => saved.push(structuredClone(state.usage)), now, sweepMs: 0, log: e => logs.push(e),
    brain: brain === null ? null : brain || (async ({ text, callId }) => { asked.push({ text, callId }); return { text: `Done: ${text}`, usedTools: true }; }),
    instructions: () => liveInstructions({ style: 'Warm cofounder.' }),
  });
  t.after(() => live.close());
  return { live, calls, saved, logs, asked, state, now };
}

test('config: key-gated, safe defaults, strict validation, no custom voices', () => {
  const off = liveConfig({});
  assert.equal(off.enabled, false);
  const on = liveConfig({ OPENAI_LIVE_API_KEY: ' sk-x ' });
  assert.deepEqual([on.enabled, on.key, on.model, on.voice, on.dailyLimitUsd, on.maxSessionMs, on.eagerness, on.idleTimeoutS],
    [true, 'sk-x', 'gpt-live-1.2', 'marin', 5, 20 * 60000, 'medium', 0]);
  assert.equal(liveConfig({ OPENAI_LIVE_API_KEY: 'k', LIVE_ENABLED: '0' }).enabled, false);
  assert.equal(liveConfig({ OPENAI_LIVE_API_KEY: 'k', LIVE_EXTRA_VOICES: 'newvoice, other' }).voices.length, LIVE_VOICES.length + 2);
  for (const bad of [{ LIVE_VOICE: 'voice_123' }, { LIVE_VOICE: 'nobody' }, { LIVE_EXTRA_VOICES: 'voice_abc' }, { LIVE_EXTRA_VOICES: 'a b' },
    { LIVE_DAILY_LIMIT_USD: '-1' }, { LIVE_DAILY_LIMIT_USD: 'lots' }, { LIVE_MAX_SESSION_MIN: '0' }, { LIVE_EAGERNESS: 'max' },
    { LIVE_IDLE_TIMEOUT_S: '3' }, { LIVE_MODEL: 'gpt-4o; rm' }, { LIVE_PRICE_AUDIO_PER_MIN: '99' }]) {
    assert.throws(() => liveConfig({ OPENAI_LIVE_API_KEY: 'k', ...bad }), Error, JSON.stringify(bad));
  }
  assert.ok(!validVoiceName('voice_123') && validVoiceName('marin') && !validVoiceName('../x'));
  assert.ok(LIVE_VOICES.some(v => v.id === 'marin') && LIVE_VOICES.every(v => !v.id.startsWith('voice_')));
});

test('cost: audio and video minutes, video is a priced subset of the call', () => {
  const prices = { audio: 0.05, video: 0.07 };
  assert.equal(sessionCost({ seconds: 60 }, prices), 0.05);
  assert.ok(Math.abs(sessionCost({ seconds: 120, videoSeconds: 60 }, prices) - 0.12) < 1e-9);
  assert.equal(sessionCost({ seconds: 30, videoSeconds: 900 }, prices), 0.035); // clipped to the call
  assert.equal(sessionCost({ seconds: -5 }, prices), 0);
});

test('start relays the offer with the key server-side and returns only the answer', async t => {
  const { live, calls, logs } = setup(t);
  const result = await live.start({ sdp: OFFER, voice: 'vesper', video: false });
  assert.equal(calls.length, 1);
  const { url, init, body } = calls[0];
  assert.equal(url, 'https://api.openai.com/v1/live/sessions');
  assert.equal(init.headers.authorization, 'Bearer fake-live-key-123');
  assert.equal(init.redirect, 'error');
  assert.deepEqual(body.transport, { type: 'webrtc', sdp: OFFER });
  assert.equal(body.session.model, 'gpt-live-1.2');
  assert.equal(body.session.audio.output.voice, 'vesper');
  assert.deepEqual(body.session.delegation, { type: 'client', acknowledgement_delay_ms: 700 });
  assert.equal(body.session.store, false);
  assert.equal(body.session.wake_policy, undefined);
  assert.match(body.session.instructions, /Warm cofounder/);
  assert.match(body.session.instructions, /Never invent a status/);
  assert.equal(result.sdp, ANSWER);
  assert.match(result.id, /^[a-f0-9]{24}$/);
  assert.equal(result.voice, 'vesper');
  assert.equal(result.deadlineMs, 20 * 60000);
  assert.ok(!JSON.stringify(result).includes('fake-live'));
  assert.ok(!JSON.stringify(logs).includes('fake-live'));
});

test('start: unknown or custom voice falls back to the default; idle policy is opt-in', async t => {
  const a = setup(t);
  assert.equal((await a.live.start({ sdp: OFFER, voice: 'voice_cloned_123' })).voice, 'marin');
  const b = setup(t, { env: { OPENAI_LIVE_API_KEY: 'k', LIVE_IDLE_TIMEOUT_S: '30', LIVE_VOICE: 'stone', LIVE_EAGERNESS: 'high' } });
  await b.live.start({ sdp: OFFER });
  assert.deepEqual(b.calls[0].body.session.wake_policy, { type: 'speech' });
  assert.equal(b.calls[0].body.session.idle_timeout_s, 30);
  assert.equal(b.calls[0].body.session.audio.output.voice, 'stone');
  assert.equal(b.calls[0].body.session.speech_eagerness, 'high');
});

test('start: refuses without key, brain, guard approval or a sane offer', async t => {
  await assert.rejects(setup(t, { env: {} }).live.start({ sdp: OFFER }), /not configured/);
  await assert.rejects(setup(t, { brain: null }).live.start({ sdp: OFFER }), /VOICE_FAST_BRAIN/);
  const { live, calls } = setup(t);
  for (const sdp of [undefined, '', 'x'.repeat(100), `v=0${'x'.repeat(70000)}`]) await assert.rejects(live.start({ sdp }), /Invalid WebRTC offer/);
  assert.equal(calls.length, 0);
  const guarded = createLive({ config: liveConfig({ OPENAI_LIVE_API_KEY: 'k' }), fetch: async () => { throw Error('must not call'); },
    state: { usage: {} }, brain: async () => ({}), guard: () => { throw Object.assign(Error('private mode'), { status: 403 }); }, sweepMs: 0 });
  await assert.rejects(guarded.start({ sdp: OFFER }), error => error.status === 403 && /private mode/.test(error.message));
});

test('start: OpenAI failures become clear messages without leaking the response', async t => {
  const failing = (status, body) => ({ reply: async () => ({ ok: false, status, json: async () => body }) });
  for (const [status, pattern] of [[401, /rejected the key/], [403, /no GPT-Live access/], [429, /rate or quota/], [400, /settings/], [500, /unavailable/]]) {
    const { live, logs } = setup(t, failing(status, { error: { code: 'x', message: 'fake-live-key-123 leaked here' } }));
    await assert.rejects(live.start({ sdp: OFFER }), error => error.status === 502 && pattern.test(error.message) && !/leaked/.test(error.message));
    assert.ok(!JSON.stringify(logs).includes('leaked'));
  }
  await assert.rejects(setup(t, { reply: async () => { throw Error('socket'); } }).live.start({ sdp: OFFER }), /unreachable/);
  await assert.rejects(setup(t, { reply: async () => ({ ok: true, status: 201, json: async () => ({ transport: { sdp: 'nope' } }) }) }).live.start({ sdp: OFFER }), /unavailable/);
  await assert.rejects(setup(t, { reply: async () => ({ ok: true, status: 201, json: async () => { throw Error('html'); } }) }).live.start({ sdp: OFFER }), /unavailable/);
});

test('metering: minutes and cost land in the daily usage ledger', async t => {
  const ctx = setup(t);
  const { live, now, state, saved } = ctx;
  const { id } = await live.start({ sdp: OFFER, video: true });
  now.advance(60_000);
  live.setVideo({ id, on: true });
  now.advance(30_000);
  live.setVideo({ id, on: false });
  now.advance(30_000);
  assert.ok(Math.abs(live.limits().spentUsd - 0.11) < 1e-6); // 90 s audio + 30 s video, live estimate
  live.end({ id });
  const bucket = state.usage.liveByDay['2026-12-19'];
  assert.deepEqual([bucket.sessions, bucket.seconds, bucket.videoSeconds], [1, 120, 30]);
  assert.ok(Math.abs(bucket.costUsd - 0.11) < 1e-6);
  assert.equal(saved.length, 1);
  assert.equal(live.end({ id }).ok, true); // idempotent
  assert.equal(saved.length, 1);
  assert.throws(() => live.beat({ id }), error => error.status === 409);
});

test('metering: OpenAI-reported seconds only raise the estimate, within reason', async t => {
  const { live, now, state } = setup(t);
  const { id } = await live.start({ sdp: OFFER });
  now.advance(100_000);
  live.beat({ id, seconds: 103 });
  live.beat({ id, seconds: 5000 }); // absurd: capped at wall clock + 5 s when booked
  live.end({ id });
  assert.equal(state.usage.liveByDay['2026-12-19'].seconds, 105);
});

test('daily limit: refuses a new call, clips the call length, stops a running one', async t => {
  const env = { OPENAI_LIVE_API_KEY: 'k', LIVE_DAILY_LIMIT_USD: '0.10' };
  const ctx = setup(t, { env });
  const { id, deadlineMs } = await ctx.live.start({ sdp: OFFER });
  assert.equal(deadlineMs, 2 * 60000); // $0.10 at $0.05/min
  ctx.now.advance(60_000);
  assert.deepEqual([ctx.live.beat({ id }).stop, ctx.live.beat({ id }).remainingMs], [false, 60_000]);
  ctx.now.advance(60_000);
  assert.equal(ctx.live.beat({ id }).stop, true);
  assert.deepEqual(await ctx.live.ask({ id, text: 'status?' }), { stop: true, text: '' });
  ctx.live.end({ id });
  await assert.rejects(ctx.live.start({ sdp: OFFER }), error => error.status === 429 && /spending limit/.test(error.message));
  assert.equal(ctx.calls.length, 1);
  // the limit resets on the next UTC day
  ctx.now.advance(24 * 3600_000);
  assert.ok((await ctx.live.start({ sdp: OFFER })).id);
  // zero blocks everything
  await assert.rejects(setup(t, { env: { OPENAI_LIVE_API_KEY: 'k', LIVE_DAILY_LIMIT_USD: '0' } }).live.start({ sdp: OFFER }), /spending limit/);
});

test('video costs more: the call length shrinks when video is negotiated', async t => {
  const { live } = setup(t, { env: { OPENAI_LIVE_API_KEY: 'k', LIVE_DAILY_LIMIT_USD: '0.14' } });
  const { id, deadlineMs } = await live.start({ sdp: OFFER, video: true });
  assert.equal(deadlineMs, 2 * 60000);
  const noVideo = await setup(t, { env: { OPENAI_LIVE_API_KEY: 'k', LIVE_DAILY_LIMIT_USD: '0.14' } }).live.start({ sdp: OFFER });
  assert.equal(noVideo.deadlineMs, 168_000);
  assert.throws(() => setup(t).live.setVideo({ id: 'a'.repeat(24), on: true }), error => error.status === 409);
  const audioOnly = setup(t);
  const a = await audioOnly.live.start({ sdp: OFFER });
  assert.throws(() => audioOnly.live.setVideo({ id: a.id, on: true }), /without video/);
  assert.equal(live.setVideo({ id, on: true }).ok, true);
});

test('one call at a time: a new start books the old call; vanished clients are booked at the last beat', async t => {
  const { live, now, state } = setup(t);
  const first = await live.start({ sdp: OFFER });
  now.advance(40_000);
  await live.start({ sdp: OFFER });
  assert.equal(state.usage.liveByDay['2026-12-19'].sessions, 1);
  assert.throws(() => live.beat({ id: first.id }), error => error.status === 409);
  now.advance(10 * 60_000); // the browser disappeared without a word
  live.sweep();
  const bucket = state.usage.liveByDay['2026-12-19'];
  assert.equal(bucket.sessions, 2);
  assert.ok(bucket.seconds > 40 && bucket.seconds < 100, `booked ${bucket.seconds}s, not the full ten minutes`);
});

test('ask: hands the owner request to the brain, speaks only a short clean answer', async t => {
  const long = `**Bold** ${'word '.repeat(300)}`;
  const { live, asked } = setup(t, { brain: async () => ({ text: long, usedTools: true }) });
  const { id } = await live.start({ sdp: OFFER });
  const answer = await live.ask({ id, text: '  What is running?  ' });
  assert.ok(answer.text.length <= 420 && !answer.text.includes('**'));
  assert.equal(answer.usedTools, true);
  assert.deepEqual(asked, []);
  const second = setup(t);
  const s = await second.live.start({ sdp: OFFER });
  assert.deepEqual(await second.live.ask({ id: s.id, text: '  What is running?  ' }), { text: 'Done: What is running?', usedTools: true });
  assert.deepEqual(second.asked, [{ text: 'What is running?', callId: s.id }]);
  for (const text of ['', '   ', 'x'.repeat(2001), 5, null]) await assert.rejects(second.live.ask({ id: s.id, text }), /Invalid text/);
  await assert.rejects(second.live.ask({ id: 'nope', text: 'hi' }), error => error.status === 409);
});

test('ask: brain failures never throw into the voice; partial work is flagged; floods are cut', async t => {
  const boom = setup(t, { brain: async () => { throw Object.assign(Error('internal /srv/secret path'), { usedTools: false }); } });
  const { id } = await boom.live.start({ sdp: OFFER });
  const failed = await boom.live.ask({ id, text: 'hello' });
  assert.equal(failed.failed, true);
  assert.ok(!/secret/.test(failed.text));
  const partial = setup(t, { brain: async () => { throw Object.assign(Error('x'), { usedTools: true }); } });
  const p = await partial.live.start({ sdp: OFFER });
  assert.match((await partial.live.ask({ id: p.id, text: 'push it' })).text, /Check Telegram/);
  const empty = setup(t, { brain: async () => ({ text: '   ' }) });
  const e = await empty.live.start({ sdp: OFFER });
  assert.equal((await empty.live.ask({ id: e.id, text: 'hi' })).failed, true);
  const slow = setup(t, { brain: () => new Promise(() => {}) });
  const s = await slow.live.start({ sdp: OFFER });
  slow.live.ask({ id: s.id, text: 'a' }); slow.live.ask({ id: s.id, text: 'b' });
  await assert.rejects(slow.live.ask({ id: s.id, text: 'c' }), error => error.status === 429);
  const flood = setup(t);
  const f = await flood.live.start({ sdp: OFFER });
  for (let i = 0; i < 30; i++) await flood.live.ask({ id: f.id, text: `q${i}` });
  await assert.rejects(flood.live.ask({ id: f.id, text: 'one more' }), error => error.status === 429);
  flood.now.advance(61_000);
  assert.ok((await flood.live.ask({ id: f.id, text: 'later' })).text);
});

test('status reports availability, voices and limits without secrets', t => {
  const on = setup(t).live.status();
  assert.deepEqual([on.available, on.reason, on.voice, on.model], [true, null, 'marin', 'gpt-live-1.2']);
  assert.equal(on.dailyLimitUsd, 5);
  assert.ok(on.voices.length > 30 && !JSON.stringify(on).includes('fake-live'));
  assert.equal(setup(t, { env: {} }).live.status().reason, 'key');
  assert.equal(setup(t, { brain: null }).live.status().reason, 'brain');
});

test('instructions: voice only, orchestrator does the work, no voice approvals, persona included', () => {
  const text = liveInstructions({ style: 'Calm and direct.' });
  assert.match(text, /hand the work to the orchestrator/);
  assert.match(text, /Spoken agreement is not an approval/);
  assert.match(text, /confirmation button in Telegram/);
  assert.match(text, /Calm and direct/);
  assert.match(text, /never imitate or claim to be a real person/);
  assert.ok(liveInstructions({ style: 'x'.repeat(20000) }).length <= 7000);
});

test('usage lines: today, limit and recent days', () => {
  const config = liveConfig({ OPENAI_LIVE_API_KEY: 'k' });
  const usage = { liveByDay: {
    '2026-12-18': { sessions: 2, seconds: 600, videoSeconds: 60, costUsd: 0.5 },
    '2026-12-19': { sessions: 1, seconds: 90, videoSeconds: 0, costUsd: 0.075 },
  } };
  const lines = liveUsageLines(usage, config, '2026-12-19');
  assert.equal(lines[0], 'GPT-Live today: 1.5 min (0.0 min video) · 1 calls · ~$0.07');
  assert.equal(lines[1], 'Daily limit: $5');
  assert.match(lines[2], /^2026-12-18: 10\.0 min \(1\.0 min video\) · 2 calls · ~\$0\.50$/);
  assert.deepEqual(liveUsageLines({}, { enabled: false }, '2026-12-19'), []);
  assert.match(liveUsageLines({}, config, '2026-12-19')[0], /no calls/);
});

// ---- TMA routes ----
const TOKEN = '123:TEST';
function sign(user) {
  const p = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify(user), query_id: 'q' });
  const check = [...p.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('\n');
  p.set('hash', createHmac('sha256', createHmac('sha256', 'WebAppData').update(TOKEN).digest()).update(check).digest('hex'));
  return p.toString();
}

test('TMA routes: owner only, every action reaches the live service', async t => {
  const seen = [];
  const live = { status: () => ({ available: true }) };
  for (const name of ['start', 'ask', 'setVideo', 'beat', 'end']) live[name] = body => { seen.push([name, body]); if (body.boom) throw Object.assign(Error('limit hit'), { status: 429 }); return { ok: true, name }; };
  const server = createTmaServer({ botToken: TOKEN, ownerId: 7, webDir: path.resolve('src/miniapp/web'), api: { live } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/api/orchestra/live`;
  const owner = { authorization: `tma ${sign({ id: 7 })}` };
  assert.equal((await fetch(base)).status, 401);
  assert.equal((await fetch(base, { headers: { authorization: `tma ${sign({ id: 8 })}` } })).status, 401);
  assert.deepEqual(await (await fetch(base, { headers: owner })).json(), { available: true });
  for (const [route, name] of [['session', 'start'], ['ask', 'ask'], ['video', 'setVideo'], ['beat', 'beat'], ['end', 'end']]) {
    assert.equal((await fetch(`${base}/${route}`, { method: 'POST', body: '{}' })).status, 401);
    const response = await fetch(`${base}/${route}`, { method: 'POST', headers: owner, body: JSON.stringify({ id: 'x' }) });
    assert.deepEqual(await response.json(), { ok: true, name });
  }
  assert.deepEqual(seen.map(([name]) => name), ['start', 'ask', 'setVideo', 'beat', 'end']);
  const refused = await fetch(`${base}/ask`, { method: 'POST', headers: owner, body: '{"boom":1}' });
  assert.deepEqual([refused.status, (await refused.json()).error], [429, 'limit hit']);
  // an external-browser voice token must never reach the paid service
  const ticket = await (await fetch(`${base}/../ticket`.replace('/live/../', '/'), { method: 'POST', headers: owner, body: '{}' })).status;
  assert.ok([200, 409].includes(ticket));
  const voiceCall = await fetch(`${base}/session`, { method: 'POST', headers: { authorization: 'Voice nope' }, body: '{}' });
  assert.equal(voiceCall.status, 401);
});

test('TMA routes: without GPT-Live the console reports unavailable instead of failing', async t => {
  const server = createTmaServer({ botToken: TOKEN, ownerId: 7, webDir: path.resolve('src/miniapp/web'), api: {} });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/api/orchestra/live`;
  const owner = { authorization: `tma ${sign({ id: 7 })}` };
  assert.deepEqual(await (await fetch(base, { headers: owner })).json(), { available: false, reason: 'key' });
  assert.equal((await fetch(`${base}/session`, { method: 'POST', headers: owner, body: '{}' })).status, 503);
});

// ---- client ----
test('transcript: rebuilds the request that led to a delegation', () => {
  const tr = liveTranscript();
  tr.add('user', 'Old question. ', 0, 900);
  tr.add('assistant', 'Old answer here.', 1000, 2500);
  tr.add('user', 'How is ', 3000, 3300);
  tr.add('user', 'the deploy going?', 3300, 4200);
  tr.add('assistant', 'Let me check.', 4400, 5000);
  assert.equal(tr.request(4300), 'How is the deploy going?');
  assert.equal(tr.request(1000), 'Old question.');
  assert.equal(tr.request(undefined), 'How is the deploy going?');
  const bare = liveTranscript();
  assert.equal(bare.request(100), '');
  bare.add('user', 'no timing');
  assert.equal(bare.request(100), 'no timing');
  const longer = liveTranscript();
  longer.add('user', 'a'.repeat(3000), 0, 10);
  assert.equal(longer.request(10).length, 1500);
});

test('rows: one row per speaker turn, streamed text accumulates', () => {
  const rows = [];
  const grouped = liveRows(role => { const row = { role, text: '' }; rows.push(row); return value => { row.text = value; }; });
  for (const [role, delta] of [['user', 'Hel'], ['user', 'lo'], ['assistant', ' Hi'], ['assistant', ' there'], ['user', 'ok']]) grouped.push(role, delta);
  grouped.push('user', '');
  assert.deepEqual(rows, [{ role: 'user', text: 'Hello' }, { role: 'assistant', text: 'Hi there' }, { role: 'user', text: 'ok' }]);
});

function fakeBrowser({ video = true, screen = true } = {}) {
  const log = { tracks: [], stopped: 0, sent: [], pc: null, replaced: [], audioPaused: false };
  const micTrack = { kind: 'audio', enabled: true, stop() { log.stopped++; } };
  const frames = kind => ({ kind: 'video', source: kind, stop() { log.stopped++; }, onended: null });
  class Channel {
    send(data) { log.sent.push(JSON.parse(data)); }
    close() { log.channelClosed = true; }
  }
  class PC {
    constructor() { log.pc = this; this.iceGatheringState = 'complete'; this.connectionState = 'new'; }
    addTrack(track) { log.tracks.push(track); }
    addTransceiver(kind, options) {
      this.video = { kind, options, currentDirection: 'sendonly', sender: { replaceTrack: async track => { log.replaced.push(track?.source ?? null); } } };
      return this.video;
    }
    createDataChannel(label) { log.label = label; this.channel = new Channel(); return this.channel; }
    async createOffer() { return { type: 'offer', sdp: OFFER }; }
    async setLocalDescription(offer) { this.localDescription = offer; }
    async setRemoteDescription(answer) { log.answer = answer; }
    close() { log.pcClosed = true; }
  }
  const devices = { getUserMedia: async constraints => ({ getAudioTracks: () => [micTrack], getVideoTracks: () => constraints.video ? [frames('camera')] : [], getTracks: () => [micTrack] }) };
  if (screen) devices.getDisplayMedia = async () => { const track = frames('screen'); return { getVideoTracks: () => [track], getTracks: () => [track] }; };
  const browser = { RTCPeerConnection: PC, Audio: class { play() { return Promise.resolve(); } pause() { log.audioPaused = true; } }, MediaStream: class {},
    navigator: { mediaDevices: devices }, crypto: { randomUUID: () => `e${log.sent.length}` } };
  void video;
  return { browser, log, micTrack };
}

function liveHarness(options = {}) {
  const env = fakeBrowser(options);
  const calls = [], events = [], rows = [];
  const answers = { ask: { text: 'Two sessions are running.' } };
  const api = async (url, body, init) => {
    calls.push([url, body, init]);
    if (url.endsWith('/session')) return { id: 'a'.repeat(24), sdp: ANSWER, deadlineMs: 600000, spentUsd: 0.1, dailyLimitUsd: 5 };
    if (url.endsWith('/ask')) { const answer = typeof answers.ask === 'function' ? await answers.ask(body) : answers.ask; return answer; }
    if (url.endsWith('/beat')) return answers.beat || { ok: true, stop: false };
    return { ok: true, spentUsd: 0.2, dailyLimitUsd: 5 };
  };
  const client = liveClient(env.browser, api, { fileTurn: options.fileTurn, voice: 'marin', video: options.video === true, settleMs: 0, nudgeMs: 40, beatMs: 20,
    ready: () => events.push('ready'), row: role => { const row = { role, text: '' }; rows.push(row); return v => { row.text = v; }; },
    phase: p => events.push(`phase:${p}`), failed: e => events.push(`failed:${e.name}`), usage: info => events.push(`usage:${info?.spentUsd}`) });
  const channelSend = event => env.log.pc.channel.onmessage({ data: JSON.stringify(event) });
  return { ...env, client, calls, events, rows, answers, channelSend, api };
}
const tick = (ms = 5) => new Promise(resolve => setTimeout(resolve, ms));

test('client: negotiates through the bot, never sends a key, and starts on session.started', async () => {
  const h = liveHarness({ video: true });
  h.client.start();
  await tick();
  const [url, body] = h.calls[0];
  assert.equal(url, '/api/orchestra/live/session');
  assert.deepEqual(body, { sdp: OFFER, voice: 'marin', video: true });
  assert.equal(h.log.label, 'oai-events');
  assert.deepEqual(h.log.answer, { type: 'answer', sdp: ANSWER });
  assert.equal(h.log.pc.video.options.direction, 'sendonly');
  assert.equal(h.log.tracks.length, 1);
  assert.ok(!h.events.includes('ready'));
  h.channelSend({ type: 'session.started', session: { id: 'live_1' } });
  assert.ok(h.events.includes('ready'));
  assert.equal(h.client.open, true);
  assert.equal(h.client.video, true);
  h.client.close();
});

test('client: transcript streams into rows; speaking then back to listening', async () => {
  const h = liveHarness();
  h.client.start();
  await tick();
  h.channelSend({ type: 'session.started' });
  h.channelSend({ type: 'session.input_transcript.delta', delta: 'Hi ', start_ms: 0, end_ms: 400 });
  h.channelSend({ type: 'session.input_transcript.delta', delta: 'there', start_ms: 400, end_ms: 800 });
  h.channelSend({ type: 'session.output_transcript.delta', delta: ' Hello!', start_ms: 900, end_ms: 1300 });
  assert.deepEqual(h.rows, [{ role: 'user', text: 'Hi there' }, { role: 'assistant', text: 'Hello!' }]);
  assert.ok(h.events.includes('phase:speaking'));
  await tick(1900);
  assert.ok(h.events.includes('phase:listening'));
  h.client.close();
});

test('client: delegation goes to the orchestrator and the answer returns as commentary', async () => {
  const h = liveHarness();
  h.client.start();
  await tick();
  h.channelSend({ type: 'session.started' });
  h.channelSend({ type: 'session.input_transcript.delta', delta: 'What is running now?', start_ms: 100, end_ms: 1500 });
  h.channelSend({ type: 'session.delegation.created', delegation: { id: 'item_1', type: 'delegation', target: 'client' }, offset_ms: 1600 });
  await tick(30);
  const ask = h.calls.find(([url]) => url.endsWith('/ask'));
  assert.deepEqual(ask[1], { id: 'a'.repeat(24), text: 'What is running now?' });
  const reply = h.log.sent.find(e => e.type === 'session.commentary.append');
  assert.equal(reply.delegation_id, 'item_1');
  assert.equal(reply.content, 'Two sessions are running.');
  assert.ok(reply.event_id);
  assert.ok(h.events.includes('phase:thinking'));
  h.client.close();
});

test('client: a slow orchestrator gets a nudge, and a newer request makes the old answer silent context', async () => {
  const h = liveHarness();
  let release;
  h.answers.ask = body => body.text.startsWith('First') ? new Promise(resolve => { release = () => resolve({ text: 'Old result.' }); }) : { text: 'New result.' };
  h.client.start();
  await tick();
  h.channelSend({ type: 'session.started' });
  h.channelSend({ type: 'session.input_transcript.delta', delta: 'First question', start_ms: 0, end_ms: 900 });
  h.channelSend({ type: 'session.delegation.created', delegation: { id: 'd1', target: 'client' }, offset_ms: 1000 });
  await tick(70);
  assert.ok(h.log.sent.some(e => e.type === 'session.commentary.append' && e.delegation_id === 'd1' && /still working/.test(e.content)));
  h.channelSend({ type: 'session.input_transcript.delta', delta: 'Second question', start_ms: 3000, end_ms: 3900 });
  h.channelSend({ type: 'session.delegation.created', delegation: { id: 'd2', target: 'client' }, offset_ms: 4000 });
  await tick(20);
  release();
  await tick(20);
  const finals = h.log.sent.filter(e => /result/.test(e.content || ''));
  assert.deepEqual(finals.map(e => [e.type, e.delegation_id, e.content]), [
    ['session.commentary.append', 'd2', 'New result.'],
    ['session.thinking.append', null, 'Earlier orchestrator answer: Old result.'],
  ]);
  h.client.close();
});

test('client: ignores non-client delegations; failures and missing text still answer the model', async () => {
  const h = liveHarness();
  h.client.start();
  await tick();
  h.channelSend({ type: 'session.started' });
  h.channelSend({ type: 'session.delegation.created', delegation: { id: 'r1', target: 'responses' }, offset_ms: 10 });
  await tick(10);
  assert.equal(h.calls.filter(([url]) => url.endsWith('/ask')).length, 0);
  h.channelSend({ type: 'session.delegation.created', delegation: { id: 'empty', target: 'client' }, offset_ms: 10 });
  await tick(10);
  assert.match(h.log.sent.find(e => e.delegation_id === 'empty').content, /not captured/);
  h.answers.ask = () => { throw Object.assign(Error('down'), { status: 500 }); };
  h.channelSend({ type: 'session.input_transcript.delta', delta: 'Anything?', start_ms: 20, end_ms: 30 });
  h.channelSend({ type: 'session.delegation.created', delegation: { id: 'bad', target: 'client' }, offset_ms: 40 });
  await tick(20);
  assert.match(h.log.sent.find(e => e.delegation_id === 'bad').content, /unavailable/);
  h.client.close();
});

test('client: the daily limit and heartbeat stop the call; usage reaches the panel', async () => {
  const h = liveHarness();
  h.answers.beat = { ok: true, stop: true, spentUsd: 5, dailyLimitUsd: 5 };
  h.client.start();
  await tick();
  h.channelSend({ type: 'session.started' });
  h.channelSend({ type: 'session.usage.updated', usage: { seconds: 42 } });
  await tick(60);
  assert.ok(h.events.includes('failed:LimitReached'));
  const beat = h.calls.find(([url]) => url.endsWith('/beat'));
  assert.deepEqual(beat[1], { id: 'a'.repeat(24), seconds: 42 });
  assert.ok(h.calls.some(([url]) => url.endsWith('/end')));
  assert.ok(h.log.sent.some(e => e.type === 'session.close'));
  assert.ok(h.events.some(e => e.startsWith('usage:')));
});

test('client: stop closes immediately, tells the server once, mute is real and reversible', async () => {
  const h = liveHarness();
  h.client.start();
  await tick();
  h.channelSend({ type: 'session.started' });
  h.client.mute(true);
  assert.equal(h.micTrack.enabled, false);
  assert.ok(h.log.sent.some(e => e.type === 'session.input_audio.mute'));
  h.client.mute(false);
  assert.equal(h.micTrack.enabled, true);
  assert.ok(h.log.sent.some(e => e.type === 'session.input_audio.unmute'));
  h.client.close();
  h.client.close();
  assert.equal(h.log.stopped >= 1, true);
  assert.equal(h.log.audioPaused, true);
  assert.equal(h.calls.filter(([url]) => url.endsWith('/end')).length, 1);
  assert.equal(h.log.sent.filter(e => e.type === 'session.close').length, 1);
  await tick(650);
  assert.equal(h.log.pcClosed, true);
});

test('client: connection and server-side session end are reported', async () => {
  const h = liveHarness();
  h.client.start();
  await tick();
  h.channelSend({ type: 'session.started' });
  h.channelSend({ type: 'session.closed', reason: 'expired' });
  assert.ok(h.events.includes('failed:LimitReached'));
  const g = liveHarness();
  g.client.start();
  await tick();
  g.channelSend({ type: 'session.started' });
  g.channelSend({ type: 'error', error: { type: 'invalid_request_error', code: 'x' } }); // non-fatal
  assert.equal(g.client.open, true);
  g.channelSend({ type: 'session.closed', reason: 'remote_hangup' });
  assert.ok(g.events.includes('failed:ConnectionLost'));
  const failing = liveHarness();
  failing.api = null;
  const bad = liveClient(failing.browser, async () => { throw Object.assign(new Error('Daily limit reached'), { status: 429 }); }, { voice: '', ready() {}, row: () => () => {}, failed: e => failing.events.push(`failed:${e.status}:${e.message}`) });
  bad.start();
  await tick();
  assert.deepEqual(failing.events, ['failed:429:Daily limit reached']);
});

test('client: screen and camera ride the pre-negotiated sender and are billed server-side', async () => {
  const h = liveHarness({ video: true });
  h.client.start();
  await tick();
  h.channelSend({ type: 'session.started' });
  await h.client.startVideo('screen');
  assert.equal(h.client.sharing, 'screen');
  assert.deepEqual(h.log.replaced, [null, 'screen'].slice(1));
  assert.deepEqual(h.calls.filter(([url]) => url.endsWith('/video')).map(c => c[1].on), [true]);
  assert.ok(h.log.sent.some(e => e.type === 'session.thinking.append' && /started sharing their screen/.test(e.content)));
  await h.client.startVideo('camera'); // switching sources stops the first
  assert.equal(h.client.sharing, 'camera');
  await h.client.stopVideo();
  assert.equal(h.client.sharing, null);
  assert.equal(h.log.replaced.at(-1), null);
  assert.ok(h.log.sent.some(e => /turned the camera off/.test(e.content || '')));
  h.client.close();
  const voiceOnly = liveHarness({ video: false });
  voiceOnly.client.start();
  await tick();
  voiceOnly.channelSend({ type: 'session.started' });
  assert.equal(voiceOnly.client.video, false);
  await assert.rejects(voiceOnly.client.startVideo('screen'), { name: 'VideoUnavailable' });
  voiceOnly.client.close();
});

test('feature detection: a WebView without getDisplayMedia offers voice only', () => {
  assert.equal(screenShareSupported({ navigator: { mediaDevices: { getUserMedia() {} } } }), false);
  assert.equal(screenShareSupported({ navigator: { mediaDevices: { getDisplayMedia() {} } } }), true);
  assert.equal(screenShareSupported({}), false);
});

// ---- engine ----
function engine({ live = true } = {}) {
  const env = fakeBrowser();
  const calls = [], states = [], sent = [];
  const api = async (url, body) => {
    calls.push(url);
    if (url.endsWith('/session')) return { id: 'b'.repeat(24), sdp: ANSWER, deadlineMs: 600000 };
    return { ok: true };
  };
  const rows = [];
  const voice = speech({ ...env.browser, speechSynthesis: { getVoices: () => [], cancel() {}, speak() { throw Error('standard speech must stay silent'); } }, SpeechSynthesisUtterance: class {} },
    text => sent.push(text), (text, phase) => states.push([text, phase]), api, () => {}, () => false, () => {}, null,
    { row: role => { rows.push(role); return () => {}; } });
  if (live) voice.useLive(true, { voice: 'stone', video: false });
  return { voice, env, calls, states, sent, rows };
}

test('engine: GPT-Live starts only on request, keeps standard speech silent and stops cleanly', async () => {
  const { voice, env, calls, states } = engine();
  assert.equal(voice.supportsLive, true);
  assert.equal(voice.liveEnabled, true);
  assert.equal(voice.supported, true);
  assert.equal(calls.length, 0, 'opening the panel never connects');
  voice.start();
  await tick();
  assert.deepEqual(calls, ['/api/orchestra/live/session']);
  env.log.pc.channel.onmessage({ data: JSON.stringify({ type: 'session.started' }) });
  assert.equal(voice.listening, true);
  assert.equal(voice.live.open, true);
  voice.say('this must not be spoken by the browser', 0);
  voice.toggleMute();
  assert.equal(voice.muted, true);
  assert.equal(env.micTrack.enabled, false);
  voice.toggleMute();
  env.log.pc.channel.onmessage({ data: JSON.stringify({ type: 'session.input_transcript.delta', delta: 'hello', start_ms: 0, end_ms: 100 }) });
  voice.stop();
  assert.equal(voice.active, false);
  assert.equal(voice.live, null);
  assert.ok(calls.includes('/api/orchestra/live/end'));
  assert.ok(states.some(([text]) => /Connecting GPT-Live/.test(text)));
  voice.useLive(false);
  assert.equal(voice.liveEnabled, false);
});

test('engine: settings cannot change mid-call and limits surface as a stop message', async () => {
  const { voice, env, states } = engine();
  voice.start();
  await tick();
  env.log.pc.channel.onmessage({ data: JSON.stringify({ type: 'session.started' }) });
  voice.useLive(false);
  assert.equal(voice.liveEnabled, true, 'locked while the call is active');
  env.log.pc.channel.onmessage({ data: JSON.stringify({ type: 'session.closed', reason: 'expired' }) });
  assert.equal(voice.active, false);
  assert.ok(states.some(([text]) => /limit reached/i.test(text)));
});

test('a live file turn reaches the normal call lane once, even with a late delegation', async () => {
  const texts = [];
  const h = liveHarness({ fileTurn: text => texts.push(text) });
  try {
    h.client.start();
    await tick();
    h.channelSend({type:'session.started'});
    h.channelSend({type:'session.input_transcript.delta', delta:'Read '});
    h.channelSend({type:'session.input_transcript.delta', delta:'this'});
    h.channelSend({type:'session.output_transcript.delta', delta:'OK'});
    h.channelSend({type:'session.delegation.created', delegation:{id:'d',target:'client'}});
    await tick(30);
    assert.deepEqual(texts, ['Read this']);
    assert.equal(h.calls.some(([url]) => url.endsWith('/ask')), false);
  } finally { h.client.close(); }
});
