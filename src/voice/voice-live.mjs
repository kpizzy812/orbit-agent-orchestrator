import { randomBytes } from 'node:crypto';
import { t } from '../i18n.mjs';
import { speechText } from '../miniapp/web/speech.js';

// GPT-Live voice backend for the Mini App console.
// Browser <-> OpenAI carry the audio/video over WebRTC. This process only (1) relays the SDP offer so the
// API key never reaches the client, (2) hands the question to the orchestrator "brain" when GPT-Live delegates,
// and (3) meters minutes and money against a daily limit.
export const LIVE_MODEL = 'gpt-live-1.2';
export const LIVE_URL = 'https://api.openai.com/v1/live/sessions';
export const DEFAULT_VOICE = 'marin';

// Built-in voices documented for GPT-Live (API names). The list may lag behind the API, so the operator can add
// names with LIVE_EXTRA_VOICES. Custom voices ("voice_…" ids, cloned or prompt-made) are deliberately never accepted.
const GROUPS = [
  ['English', ['marin', 'gleam', 'meridian', 'stone', 'willow', 'halo', 'vesper', 'pearl', 'quartz', 'ripple', 'delta', 'cinder', 'beacon', 'aabha']],
  ['Spanish', ['calandria', 'compas', 'hornero', 'luciernaga', 'destello', 'senda', 'lino']],
  ['Portuguese', ['bossa', 'tempo']],
  ['German', ['nuri', 'juni', 'flitz']],
  ['French', ['brise', 'sillage']],
  ['Turkish', ['yaz', 'orkun']],
  ['Arabic', ['yomna', 'nader']],
  ['Hindi', ['nira']],
  ['Japanese', ['harema', 'shida']],
  ['Korean', ['noeul', 'sandeul']],
  ['Mandarin', ['bailin', 'tanyang']],
];
export const LIVE_VOICES = Object.freeze(GROUPS.flatMap(([group, ids]) => ids.map(id => Object.freeze({ id, group }))));
const VOICE_NAME = /^[a-z][a-z0-9_-]{1,31}$/;
export const validVoiceName = name => typeof name === 'string' && VOICE_NAME.test(name) && !name.startsWith('voice_');

const DEFAULTS = Object.freeze({ dailyLimitUsd: 5, maxSessionMin: 20, audioPerMin: 0.05, videoPerMin: 0.07, ackDelayMs: 700 });

function number(env, key, fallback, min, max) {
  const raw = env[key];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max) throw Error(`${key} must be a number from ${min} to ${max}`);
  return value;
}

export function liveConfig(env = {}) {
  const key = String(env.OPENAI_LIVE_API_KEY || '').trim();
  const model = String(env.LIVE_MODEL || LIVE_MODEL).trim();
  if (!/^gpt-live-[\w.-]{1,24}$/.test(model)) throw Error('Unexpected LIVE_MODEL');
  const extra = String(env.LIVE_EXTRA_VOICES || '').split(',').map(v => v.trim()).filter(Boolean);
  if (!extra.every(validVoiceName)) throw Error('LIVE_EXTRA_VOICES: built-in voice names only (no voice_ ids)');
  const voices = [...LIVE_VOICES, ...extra.filter(id => !LIVE_VOICES.some(v => v.id === id)).map(id => ({ id, group: 'Other' }))];
  const voice = String(env.LIVE_VOICE || DEFAULT_VOICE).trim();
  if (!voices.some(v => v.id === voice)) throw Error('Unexpected LIVE_VOICE');
  const eagerness = String(env.LIVE_EAGERNESS || 'medium').trim();
  if (!['low', 'medium', 'high'].includes(eagerness)) throw Error('LIVE_EAGERNESS must be low, medium or high');
  const idleTimeoutS = number(env, 'LIVE_IDLE_TIMEOUT_S', 0, 0, 60);
  if (idleTimeoutS && idleTimeoutS < 5) throw Error('LIVE_IDLE_TIMEOUT_S must be 0 (off) or 5–60');
  return {
    key, model, voice, voices, eagerness,
    enabled: Boolean(key) && env.LIVE_ENABLED !== '0',
    dailyLimitUsd: number(env, 'LIVE_DAILY_LIMIT_USD', DEFAULTS.dailyLimitUsd, 0, 1000),
    maxSessionMs: Math.round(number(env, 'LIVE_MAX_SESSION_MIN', DEFAULTS.maxSessionMin, 1, 120) * 60000),
    prices: { audio: number(env, 'LIVE_PRICE_AUDIO_PER_MIN', DEFAULTS.audioPerMin, 0, 5), video: number(env, 'LIVE_PRICE_VIDEO_PER_MIN', DEFAULTS.videoPerMin, 0, 5) },
    idleTimeoutS,
    ackDelayMs: Math.round(number(env, 'LIVE_ACK_DELAY_MS', DEFAULTS.ackDelayMs, 0, 5000)),
  };
}

// Cost of a finished session. Video seconds are billed at the higher rate; they are a subset of the session.
export function sessionCost({ seconds, videoSeconds = 0 }, prices) {
  const total = Math.max(0, seconds), video = Math.min(Math.max(0, videoSeconds), total);
  return ((total - video) * prices.audio + video * prices.video) / 60;
}

// The voice model is only the voice and face. It has no tools of its own: everything real goes to the orchestrator.
export function liveInstructions({ style = '' } = {}) {
  return [
    t('You are the voice of the Orbit orchestrator, a personal cofounder-style assistant, in a live voice conversation with its owner. Speak the owner\'s language, naturally, in one or two short sentences. No lists, markup, links or file paths aloud.'),
    t('You know nothing about the owner\'s projects, sessions, tasks or servers by yourself. For any question about them, and for any request to do something (start, check, stop, schedule, publish), hand the work to the orchestrator instead of answering from memory. Never invent a status.'),
    t('While the orchestrator is working, keep the talk alive in a few natural words (for example that you are checking). Do not guess or promise a result before it arrives.'),
    t('When the orchestrator\'s answer arrives, say it briefly in your own words and add nothing to it. If it says an action waits for confirmation, tell the owner to press the confirmation button in Telegram. Never say a push, merge, deploy, release or publication happened until the answer says it did.'),
    t('Spoken agreement is not an approval. Never ask for, read out or accept confirmation codes, passwords or keys. If you see a secret on a shared screen or camera, say that you see one and do not read it.'),
    t('Stay yourself: never imitate or claim to be a real person.'),
    style && t('Persona and style of the owner\'s orchestrator:\n{style}', { style: String(style).slice(0, 3000) }),
  ].filter(Boolean).join('\n\n').slice(0, 7000);
}

const fail = (status, message) => Object.assign(new Error(message), { status });
const SESSION_ID = /^[a-f0-9]{24}$/;
const HEARTBEAT_GRACE_MS = 45_000;   // a client that stops sending beats is treated as gone after this
const DEAD_AFTER_MS = 120_000;

export function createLive({ config, fetch = globalThis.fetch, state, save = () => {}, brain, instructions = () => liveInstructions(),
  guard = () => {}, now = Date.now, log = () => {}, sweepMs = 30_000, timeoutMs = 15_000 }) {
  const sessions = new Map();
  const day = at => new Date(at).toISOString().slice(0, 10);
  const ledger = () => ((state.usage ||= {}).liveByDay ||= {});
  const bucket = at => (ledger()[day(at)] ||= { sessions: 0, seconds: 0, videoSeconds: 0, costUsd: 0 });
  const priceOf = video => video ? config.prices.video : config.prices.audio;

  function elapsedOf(s, at = now()) { return Math.max(0, Math.min(at, s.startedAt + s.deadlineMs) - s.startedAt); }
  function videoMsOf(s, at = now()) {
    const end = Math.min(at, s.startedAt + s.deadlineMs);
    return s.videoMs + (s.videoSince ? Math.max(0, end - s.videoSince) : 0);
  }
  const accrued = (s, at = now()) => sessionCost({ seconds: elapsedOf(s, at) / 1000, videoSeconds: videoMsOf(s, at) / 1000 }, config.prices);
  const spent = () => (ledger()[day(now())]?.costUsd || 0) + [...sessions.values()].reduce((sum, s) => sum + accrued(s), 0);

  function finish(s, endAt = now(), reason = 'ended') {
    if (!sessions.delete(s.id)) return;
    const at = Math.min(endAt, s.startedAt + s.deadlineMs);
    const seconds = Math.max(elapsedOf(s, at) / 1000, Math.min(s.reportedSeconds, elapsedOf(s, at) / 1000 + 5));
    const videoSeconds = videoMsOf(s, at) / 1000;
    const b = bucket(at);
    b.sessions += 1;
    b.seconds = Math.round((b.seconds + seconds) * 10) / 10;
    b.videoSeconds = Math.round((b.videoSeconds + videoSeconds) * 10) / 10;
    b.costUsd = Math.round((b.costUsd + sessionCost({ seconds, videoSeconds }, config.prices)) * 1e6) / 1e6;
    b.updatedAt = at;
    for (const old of Object.keys(ledger()).sort().slice(0, -60)) delete ledger()[old];
    save();
    log({ event: 'live.session.end', reason, seconds: Math.round(seconds), videoSeconds: Math.round(videoSeconds) });
  }

  function sweep() {
    const at = now();
    for (const s of [...sessions.values()]) {
      if (at - s.lastSeen > DEAD_AFTER_MS || at >= s.startedAt + s.deadlineMs + HEARTBEAT_GRACE_MS) {
        finish(s, Math.min(s.lastSeen + HEARTBEAT_GRACE_MS, at), 'lost');
      }
    }
  }
  const timer = sweepMs > 0 ? setInterval(sweep, sweepMs) : null;
  timer?.unref?.();

  function find(id) {
    sweep();
    const s = typeof id === 'string' && SESSION_ID.test(id) ? sessions.get(id) : null;
    if (!s) throw fail(409, t('The GPT-Live session is not active.'));
    s.lastSeen = now();
    return s;
  }

  const limits = () => {
    const used = spent();
    return { dailyLimitUsd: config.dailyLimitUsd, spentUsd: Math.round(used * 1e4) / 1e4, remainingUsd: Math.max(0, Math.round((config.dailyLimitUsd - used) * 1e4) / 1e4), maxSessionMs: config.maxSessionMs };
  };

  function reason() {
    if (!config.enabled) return 'key';
    if (!brain) return 'brain';
    return null;
  }

  function status() {
    sweep();
    return { available: !reason(), reason: reason(), model: config.model, voice: config.voice, voices: config.voices, video: true, ...limits() };
  }

  function checkOffer(sdp) {
    if (typeof sdp !== 'string' || sdp.length < 20 || sdp.length > 60_000 || !sdp.startsWith('v=0')) throw fail(400, t('Invalid WebRTC offer.'));
  }

  async function start({ sdp, voice, video } = {}) {
    if (!config.enabled) throw fail(503, t('GPT-Live is not configured on this server.'));
    if (!brain) throw fail(503, t('GPT-Live needs the fast voice brain (VOICE_FAST_BRAIN=1).'));
    guard();
    checkOffer(sdp);
    sweep();
    for (const old of [...sessions.values()]) finish(old, now(), 'replaced');
    const withVideo = video === true;
    const price = priceOf(withVideo);
    const remaining = config.dailyLimitUsd - spent();
    if (remaining < price) throw fail(429, t('The daily GPT-Live spending limit is reached (${limit}). It resets at 00:00 UTC.', { limit: config.dailyLimitUsd }));
    const deadlineMs = Math.min(config.maxSessionMs, price > 0 ? Math.floor(remaining / price * 60000) : config.maxSessionMs);
    const chosen = config.voices.some(v => v.id === voice) ? voice : config.voice;
    const session = {
      model: config.model,
      instructions: instructions(),
      audio: { output: { voice: chosen } },
      speech_eagerness: config.eagerness,
      delegation: { type: 'client', acknowledgement_delay_ms: config.ackDelayMs },
      store: false,
      ...(config.idleTimeoutS ? { wake_policy: { type: 'speech' }, idle_timeout_s: config.idleTimeoutS } : {}),
    };
    let res;
    try {
      res = await fetch(LIVE_URL, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
        headers: { authorization: `Bearer ${config.key}`, 'content-type': 'application/json' },
        body: JSON.stringify({ session, transport: { type: 'webrtc', sdp } }),
      });
    } catch { throw fail(502, t('GPT-Live is unreachable. Try again.')); }
    let body = null;
    try { body = await res.json(); } catch { /* not JSON */ }
    const answer = body?.transport?.sdp;
    if (!res.ok || typeof answer !== 'string' || !answer.startsWith('v=0')) {
      log({ event: 'live.session.error', status: res.status, code: String(body?.error?.code || body?.error?.type || '').slice(0, 60) });
      if (res.status === 401 || res.status === 403) throw fail(502, t('OpenAI rejected the key, or the account has no GPT-Live access.'));
      if (res.status === 429) throw fail(502, t('OpenAI rate or quota limit. Try again later.'));
      if (res.status === 400) throw fail(502, t('OpenAI rejected the session settings.'));
      throw fail(502, t('GPT-Live is unavailable. Try again.'));
    }
    const id = randomBytes(12).toString('hex');
    const at = now();
    sessions.set(id, { id, startedAt: at, lastSeen: at, deadlineMs, video: withVideo, videoSince: null, videoMs: 0, reportedSeconds: 0, asks: [], inflight: 0 });
    log({ event: 'live.session.start', video: withVideo, voice: chosen });
    return { id, sdp: answer, voice: chosen, model: config.model, video: withVideo, deadlineMs, ...limits() };
  }

  // GPT-Live handed a request to us. Text comes from the owner's own authenticated Mini App.
  async function ask({ id, text } = {}) {
    const s = find(id);
    if (typeof text !== 'string' || !text.trim() || text.length > 2000) throw fail(400, t('Invalid text.'));
    const at = now();
    if (at >= s.startedAt + s.deadlineMs || spent() >= config.dailyLimitUsd) return { stop: true, text: '' };
    s.asks = s.asks.filter(x => x > at - 60_000);
    if (s.asks.length >= 30 || s.inflight >= 2) throw fail(429, t('Too many requests. Slow down.'));
    s.asks.push(at);
    s.inflight++;
    try {
      const answer = await brain({ text: text.trim(), callId: id });
      const spoken = speechText(answer?.text, { limit: 420 });
      if (!spoken) throw Error('empty');
      return { text: spoken, usedTools: Boolean(answer.usedTools) };
    } catch (error) {
      log({ event: 'live.ask.error', usedTools: Boolean(error?.usedTools) });
      return { failed: true, text: error?.usedTools ? t('I did not get an exact status. Check Telegram before repeating.') : t('The orchestrator did not respond. Try again.') };
    } finally { s.inflight--; }
  }

  function setVideo({ id, on } = {}) {
    const s = find(id);
    if (!s.video) throw fail(409, t('This GPT-Live session was started without video.'));
    const at = now();
    if (on === true && !s.videoSince) s.videoSince = at;
    if (on !== true && s.videoSince) { s.videoMs += Math.max(0, at - s.videoSince); s.videoSince = null; }
    return { ok: true };
  }

  // Heartbeat from the client every ~30 s; `seconds` is OpenAI's own usage counter (never lowers our estimate).
  function beat({ id, seconds } = {}) {
    const s = find(id);
    if (Number.isFinite(seconds) && seconds >= 0 && seconds < 36000) s.reportedSeconds = Math.max(s.reportedSeconds, seconds);
    const at = now();
    const remainingMs = Math.max(0, s.startedAt + s.deadlineMs - at);
    const used = limits();
    const stop = remainingMs <= 0 || used.remainingUsd <= 0;
    return { ok: true, stop, remainingMs, ...used };
  }

  function end({ id } = {}) {
    sweep();
    const s = typeof id === 'string' && SESSION_ID.test(id) ? sessions.get(id) : null;
    if (s) finish(s, now(), 'closed');
    return { ok: true, ...limits() };
  }

  function close() {
    clearInterval(timer);
    for (const s of [...sessions.values()]) finish(s, now(), 'shutdown');
  }

  return { status, start, ask, setVideo, beat, end, close, sweep, limits };
}

// One short block for /usage: today's and recent GPT-Live minutes and money.
export function liveUsageLines(usage, config, today = new Date().toISOString().slice(0, 10)) {
  const days = Object.keys(usage?.liveByDay || {}).sort().slice(-7).reverse();
  if (!days.length && !config?.enabled) return [];
  const fmt = b => t('{min} min ({video} min video) · {sessions} calls · ~${cost}', {
    min: (b.seconds / 60).toFixed(1), video: (b.videoSeconds / 60).toFixed(1), sessions: b.sessions, cost: b.costUsd.toFixed(2) });
  const todayBucket = usage?.liveByDay?.[today];
  const lines = [t('GPT-Live today: {line}', { line: todayBucket ? fmt(todayBucket) : t('no calls') })];
  if (config?.enabled) lines.push(t('Daily limit: ${limit}', { limit: config.dailyLimitUsd }));
  for (const d of days.filter(d => d !== today).slice(0, 5)) lines.push(`${d}: ${fmt(usage.liveByDay[d])}`);
  return lines;
}
