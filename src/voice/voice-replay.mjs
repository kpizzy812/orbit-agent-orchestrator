import { isFishVoice } from '../miniapp/web/rtc.js';
import { createHash } from 'node:crypto';
import { t } from '../i18n.mjs';
import { speechText, SHORTCUT_FISH_TIMEOUT } from './fish-tts.mjs';

// One owner per TMA server. Never store transcripts, credentials or audio on disk.
const maxBytes = 16 * 1024 * 1024;
const error = (status, message) => Object.assign(new Error(message), { status });
export function createReplay({ fish, piper }) {
  const cache = new Map(), pending = new Map(), requests = [];
  let bytes = 0;
  function drop(key) {
    const entry = cache.get(key);
    clearTimeout(entry.timer);
    bytes -= entry.audio.length;
    cache.delete(key);
  }
  async function render(key, text, voice) {
    try {
      const audio = isFishVoice(voice) ? await fish(text, 1, 'pcm', SHORTCUT_FISH_TIMEOUT, voice) : await piper.speak(text, voice);
      if (!Buffer.isBuffer(audio) || !audio.length || audio.length > maxBytes) throw Error();
      while (cache.size >= 24 || bytes + audio.length > maxBytes) drop(cache.keys().next().value);
      bytes += audio.length;
      cache.set(key, { audio, timer:setTimeout(() => drop(key), 300_000).unref() });
      return audio;
    } catch { throw error(503, t('Could not voice the message. Check the voice selection.')); }
  }
  return async body => {
    const now = Date.now();
    while (requests.length && requests[0] <= now - 60_000) requests.shift();
    const busy = () => error(429, t('Too many requests. Try again in a minute.'));
    if (requests.length >= 24) throw busy();
    requests.push(now);
    const { text, voice } = body || {};
    if (typeof text !== 'string' || text.length > 1200 || (!isFishVoice(voice) && !['dmitri','irina'].includes(voice))) {
      throw error(400, t('Invalid message or voice'));
    }
    const clean = speechText(text);
    if (!clean || clean.length > 1200) throw error(400, t('No text to voice'));
    const key = createHash('sha256').update(voice).update('\0').update(clean).digest('hex');
    if (cache.has(key)) return cache.get(key).audio;
    if (pending.has(key)) return pending.get(key);
    if (pending.size >= 2) throw busy();
    const task = render(key, clean, voice).finally(() => pending.delete(key));
    pending.set(key, task);
    return task;
  };
}
