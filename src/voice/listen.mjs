import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { speechText } from '../miniapp/web/speech.js';

// "Listen" under a reply: text -> one Telegram voice message (ogg/opus). Only Node holds the provider credentials.
// Long text is spoken in chunks that are joined into a single message; results are cached so a second tap is free.
export const LISTEN_MAX_CHARS = 6000;
const CHUNK_CHARS = 800;       // far below Piper's 1200 and Fish's 3000 per request
const CACHE_MAX = 32;
const CACHE_BYTES = 24 * 1024 * 1024;
const CACHE_TTL = 3_600_000;
const GAP_MS = 250;            // silence between chunks
const RATE = 48000;

export const LISTEN_VOICES = ['fish', 'fish-street', 'dmitri', 'irina'];
export const isListenVoice = (voice) => LISTEN_VOICES.includes(voice);

// Sentence-aware split of cleaned speech text into pieces of at most `size` characters.
export function chunkSpeech(text, size = CHUNK_CHARS) {
  const parts = text.split('\n').flatMap(line => line.match(/[^.!?…]+(?:[.!?…]+["»”')]*|$)\s*/gu) || [line]);
  const chunks = [];
  let current = '';
  for (let part of parts) {
    part = part.trim();
    if (!part) continue;
    while (part.length > size) {                                 // one sentence longer than a chunk: cut at a space
      const cut = Math.max(part.lastIndexOf(' ', size), Math.floor(size / 2));
      if (current) { chunks.push(current); current = ''; }
      chunks.push(part.slice(0, cut).trim());
      part = part.slice(cut).trim();
    }
    if (current && current.length + part.length + 1 > size) { chunks.push(current); current = ''; }
    current = current ? `${current} ${part}` : part;
  }
  if (current) chunks.push(current);
  return chunks;
}

// Text actually spoken: no markup/code/links/secrets, cut at a sentence end when over the limit.
export function listenText(raw, limit = LISTEN_MAX_CHARS) {
  const clean = speechText(raw);
  if (clean.length <= limit) return { text: clean, truncated: false };
  const head = clean.slice(0, limit);
  const end = Math.max(head.lastIndexOf('. '), head.lastIndexOf('\n'), head.lastIndexOf('! '), head.lastIndexOf('? '));
  return { text: (end > limit * .5 ? head.slice(0, end + 1) : head).trim(), truncated: true };
}

function ffmpeg(args, input, timeout = 20_000) {
  return new Promise((resolve, reject) => {
    const child = execFile('ffmpeg', ['-nostdin', '-v', 'error', ...args],
      { env: { PATH: process.env.PATH }, encoding: 'buffer', timeout, maxBuffer: 64 * 1024 * 1024 },
      (error, out) => error || !out?.length ? reject(error || Error('empty audio')) : resolve(out));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

// Any audio (wav/mp3) -> raw 48 kHz mono PCM; PCM -> ogg/opus voice note.
export const toPcm = (audio) => ffmpeg(['-i', 'pipe:0', '-map_metadata', '-1', '-ac', '1', '-ar', String(RATE), '-f', 's16le', 'pipe:1'], audio);
export const pcmToOpus = (pcm) => ffmpeg(['-f', 's16le', '-ar', String(RATE), '-ac', '1', '-i', 'pipe:0', '-map_metadata', '-1',
  '-c:a', 'libopus', '-b:a', '32k', '-application', 'voip', '-f', 'ogg', 'pipe:1'], pcm);

const busy = () => Object.assign(Error('Too many voice requests'), { status: 429 });

// fish: (text, rate, 'mp3', timeout, preset) -> mp3 | null; piper: { speak(text, voice) -> wav } | null
export function createListen({ fish = null, piper = null, encode = { toPcm, pcmToOpus }, now = () => performance.now(), log = () => {},
  maxPending = 3, fishTimeout = 15_000 } = {}) {
  const cache = new Map(), pending = new Map();
  let bytes = 0;
  const drop = (key) => { const entry = cache.get(key); if (!entry) return; clearTimeout(entry.timer); bytes -= entry.audio.length; cache.delete(key); };

  const available = (voice) => (voice === 'fish' || voice === 'fish-street' ? Boolean(fish) || Boolean(piper) : Boolean(piper));

  async function speakChunk(text, voice, info) {
    if ((voice === 'fish' || voice === 'fish-street') && fish) {
      try { const audio = await fish(text, 1, 'mp3', fishTimeout, voice); info.provider = 'fish'; return audio; } catch { /* local fallback */ }
    }
    if (!piper) throw Error('Speech unavailable');
    const audio = await piper.speak(text, voice === 'irina' ? 'irina' : 'dmitri');
    info.provider ||= 'piper';
    return audio;
  }

  async function render(key, raw, voice) {
    const t0 = now();
    const { text, truncated } = listenText(raw);
    if (!text) throw Object.assign(Error('No text to voice'), { status: 400 });
    const chunks = chunkSpeech(text);
    const info = {};
    const pcm = new Array(chunks.length);
    let next = 0;
    // Two chunks in flight: enough to hide provider latency, gentle on Piper's queue.
    await Promise.all(Array.from({ length: Math.min(2, chunks.length) }, async () => {
      while (next < chunks.length) {
        const i = next++;
        pcm[i] = await encode.toPcm(await speakChunk(chunks[i], voice, info));
      }
    }));
    const t1 = now();
    const gap = Buffer.alloc(RATE * 2 * GAP_MS / 1000);
    const joined = Buffer.concat(pcm.flatMap((part, i) => (i ? [gap, part] : [part])));
    const audio = await encode.pcmToOpus(joined);
    const t2 = now();
    const seconds = joined.length / (RATE * 2);
    log({ event: 'voice.listen', provider: info.provider, chars: text.length, chunks: chunks.length, audioSec: +seconds.toFixed(1),
      synthMs: Math.round(t1 - t0), encodeMs: Math.round(t2 - t1), totalMs: Math.round(t2 - t0), bytes: audio.length });
    const result = { audio, seconds: Math.max(1, Math.round(seconds)), truncated, provider: info.provider };
    while (cache.size >= CACHE_MAX || bytes + audio.length > CACHE_BYTES) {
      if (!cache.size) break;
      drop(cache.keys().next().value);
    }
    bytes += audio.length;
    cache.set(key, { ...result, timer: setTimeout(() => drop(key), CACHE_TTL).unref() });
    return result;
  }

  // Resolves to { audio, seconds, truncated, provider, cached }. Same text + voice never renders twice.
  async function voiceNote(raw, voice) {
    if (!isListenVoice(voice) || !available(voice)) throw Object.assign(Error('Voice unavailable'), { status: 503 });
    const key = createHash('sha256').update(voice).update('\0').update(String(raw)).digest('hex');
    const hit = cache.get(key);
    if (hit) { cache.delete(key); cache.set(key, hit); return { ...hit, cached: true }; }
    if (pending.has(key)) return pending.get(key);
    if (pending.size >= maxPending) throw busy();
    const task = render(key, raw, voice).finally(() => pending.delete(key));
    pending.set(key, task);
    return task;
  }

  return { voiceNote, available, size: () => cache.size };
}
