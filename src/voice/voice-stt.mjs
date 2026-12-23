import { isSpeechNoise } from '../miniapp/web/speech.js';
import { data as langData, t } from '../i18n.mjs';

// Only inspect the fixed PCM16 mono WAV produced by rtc/worker.py. Browser
// recordings are compressed: their byte length is not a duration or volume.
function pcmMetrics(bytes) {
  if (bytes.length < 46 || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 36, 40) !== 'data' ||
      bytes.readUInt32LE(24) !== 16000 || bytes.readUInt16LE(22) !== 1 || bytes.readUInt16LE(34) !== 16) return null;
  let energy = 0;
  for (let i=44; i+1<bytes.length; i+=2) energy += bytes.readInt16LE(i)**2;
  return { duration:(bytes.length-44)/32000, rms:Math.sqrt(energy*2/(bytes.length-44)) };
}

export function filterTranscript(data, metrics, max = 4000) {
  const segments = Array.isArray(data?.segments) ? data.segments : [];
  const good = segments.filter(s => typeof s?.text === 'string' && !(s.no_speech_prob >= .75 || s.avg_logprob < -1.1));
  const raw = segments.length ? good.map(s=>s.text.trim()).join(' ') : data?.text;
  if (typeof raw !== 'string') return '';
  const text = raw.trim().slice(0,max);
  const norm = text.toLowerCase().replace(langData('voice.stt.normalize', /[^a-z0-9]+/gu),' ').trim();
  if (!norm || isSpeechNoise(text)) return '';
  const duration = metrics?.duration ?? data.duration;
  const weak = metrics?.rms < 850 || (good.length && good.every(s => s.no_speech_prob > .35 || s.avg_logprob < -.75));
  const artifact = langData('voice.stt.artifact', ARTIFACT).test(norm);
  if (artifact && (weak || duration <= 2.2 || duration == null)) return '';
  if (duration < .2 || (weak && norm.length === 1)) return '';
  return text;
}

// Authenticated TMA only. Never persist audio or forward Telegram credentials.
// This prompt accompanies every recording sent to Groq. Never include project or account names.
// A natural sentence conditions Whisper's style and spelling better than a bare list.
const VOCABULARY = 'Hello! This is an ordinary conversation in English with technical terms: Orbit, Codex, Claude, Opus, Sonnet, Telegram, worktree, deploy, orchestrator.';
const ARTIFACT = /^(?:thanks for watching|thank you(?: for (?:watching|listening))?|bye|to be continued|(?:subtitles?|captions?)(?: by .*)?)$/;

// `key` may be a function: a key saved in the bot settings works from the next recording, without a restart.
export function createStt(keySource, fetcher = fetch, model = process.env.STT_MODEL, { concurrency = 1 } = {}) {
  const modelId = model?.trim() || 'whisper-large-v3';
  const fail = (status, error) => { throw Object.assign(new Error(error), { status }); };
  let attempts = [], inFlight = 0;
  return async function transcribe(req, { full = false, signal, allowed = () => true } = {}) {
    const key = (typeof keySource === 'function' ? keySource() : keySource)?.trim();
    if (!key) fail(503, t('Recognition is disabled'));
    const startedAt = Date.now();
    const mime = req.headers['content-type']?.split(';')[0];
    if (!['audio/mp4', 'audio/ogg', 'audio/webm', 'audio/wav'].includes(mime)) fail(415, t('Unsupported audio'));
    const parts = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 512000) fail(413, t('The recording is too long'));
      parts.push(chunk);
    }
    if (size < 1000) fail(400, t('The recording is too short'));
    const metrics = mime === 'audio/wav' ? pcmMetrics(Buffer.concat(parts)) : null;
    if (metrics && (metrics.rms < 230 || metrics.duration < .2)) return {text:''};
    const now = Date.now();
    attempts = attempts.filter(time => time > now - 3600000);
    if (inFlight >= concurrency || attempts.length >= 360 || attempts.filter(time => time > now - 60000).length >= 25) fail(429, t('Recognition limit reached'));
    inFlight++;
    attempts.push(now);
    let rejected = false;
    try {
      const form = new FormData();
      form.append('file', new Blob(parts, { type:mime }), `voice.${mime.slice(6)}`);
      form.append('model', modelId);
      form.append('prompt', langData('voice.stt.vocabulary', VOCABULARY));
      form.append('language', langData('voice.stt.language', 'en'));
      form.append('response_format', 'verbose_json');
      form.append('temperature', '0');
      if (signal?.aborted || !allowed()) fail(499, t('Recognition is disabled'));
      const timeout = AbortSignal.timeout(15000);
      const response = await fetcher('https://api.groq.com/openai/v1/audio/transcriptions', {
        method:'POST', headers:{ authorization:`Bearer ${key}` }, body:form, signal:signal ? AbortSignal.any([signal, timeout]) : timeout, redirect:'error',
      });
      if (!response.ok) { rejected = [401, 403].includes(response.status); throw Error(); }
      const data = await response.json();
      const text = filterTranscript(data, metrics, full ? Infinity : 4000);
      const meta = { provider:'groq', model:modelId, stt_ms:Date.now() - startedAt };
      return full ? { text, tooLong: text.length > 4000, ...meta } : { text, ...meta };
    } catch { throw Object.assign(new Error(t('Could not recognize the speech')), { status:502, rejected }); }
    finally { inFlight--; }
  };
}
