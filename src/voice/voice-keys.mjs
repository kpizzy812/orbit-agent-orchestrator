// Speech keys the owner pastes in the bot (/settings -> Voice): Groq for recognition, Fish Audio for synthesis.
// They live in <data>/voice.env (mode 0600, git-ignored, on the data volume in Docker) and win over the server
// environment, so nobody edits .env and a recreated container keeps them. Values stay in the bot process.
import { createEnvFile } from '../private/env-file.mjs';
import { createFishTts, validFishVoiceId } from './fish-tts.mjs';

export const VOICE_KEY_NAMES = Object.freeze(['STT_API_KEY', 'FISH_API_KEY', 'FISH_VOICE_ID']);
export const VOICE_KEY_BY_SHORT = Object.freeze({ stt: 'STT_API_KEY', fish: 'FISH_API_KEY', id: 'FISH_VOICE_ID' });
export const VOICE_SHORT_BY_KEY = Object.freeze({ STT_API_KEY: 'stt', FISH_API_KEY: 'fish', FISH_VOICE_ID: 'id' });
const CHECK_TIMEOUT_MS = 12_000;

// Both providers issue long unbroken tokens; names-with-dashes, questions and commands are ordinary messages.
const keyRuns = (text) => (text.match(/[A-Za-z0-9_-]{20,512}/g) || []).filter(run => /[A-Za-z0-9]{20}/.test(run) && /\d/.test(run));
export const hasKeyLikeText = (text) => typeof text === 'string' && text.length <= 600 && keyRuns(text).length > 0;
// A Groq key pasted on its own, without tapping the button first.
export const isBareGroqKey = (text) => typeof text === 'string' && /^gsk_[A-Za-z0-9]{20,200}$/.test(text.trim());

// "gsk_...", "my key: gsk_..." or a voice page link -> the bare value; null when it is not exactly one token.
export function extractVoiceValue(name, raw) {
  const text = String(raw || '').trim();
  if (name === 'FISH_VOICE_ID') return text.match(/(?<![a-f0-9])[a-f0-9]{32}(?![a-f0-9])/i)?.[0].toLowerCase() ?? null;
  const runs = keyRuns(text);
  return VOICE_KEY_NAMES.includes(name) && runs.length === 1 ? runs[0] : null;
}

// env: speech settings of the server environment this process may use ({} for hosted clients).
export function createVoiceKeyStore({ filePath, env = {} }) {
  const file = createEnvFile(filePath);
  let saved = {}, errorCode = '';
  function reload() {
    try { saved = file.read() || {}; errorCode = ''; }
    catch (err) { saved = {}; errorCode = err?.code || 'EIO'; }
  }
  reload();
  const known = (name) => { if (!VOICE_KEY_NAMES.includes(name)) throw Object.assign(new Error('unknown_key'), { code: 'EINVAL' }); };
  const source = (name) => (saved[name] ? 'bot' : env[name]?.trim() ? 'env' : '');
  return {
    filePath,
    get: (name) => saved[name] || env[name]?.trim() || '',
    source,
    // Where each value comes from ('bot', 'env' or ''), never the value itself.
    status: () => ({ readable: !errorCode, errorCode, stt: source('STT_API_KEY'), fish: source('FISH_API_KEY'), voice: source('FISH_VOICE_ID') }),
    set(name, value) {
      known(name);
      if (extractVoiceValue(name, value) !== value) throw Object.assign(new Error('invalid_format'), { code: 'EINVAL' });
      file.update(name, value);
      reload();
    },
    clear(name) { known(name); file.update(name, null); reload(); },
  };
}

// One second of a quiet tone: a valid request that checks the key, the model and the account limits together.
function testWav() {
  const samples = 16_000, wav = Buffer.alloc(44 + samples * 2);
  wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16_000, 24); wav.writeUInt32LE(32_000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write('data', 36); wav.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) wav.writeInt16LE(Math.round(Math.sin(i / 6) * 2000), 44 + i * 2);
  return wav;
}

const reason = (status) => ({ 400: 'bad_request', 401: 'rejected', 402: 'no_funds', 403: 'forbidden', 404: 'no_model' })[status] || 'network';

// Each check makes one real request and returns { ok } or { ok: false, code }; provider texts are never passed on.
export async function checkSttKey(key, { fetcher = fetch, model } = {}) {
  try {
    const form = new FormData();
    form.append('file', new Blob([testWav()], { type: 'audio/wav' }), 'check.wav');
    form.append('model', model?.trim() || 'whisper-large-v3');
    const response = await fetcher('https://api.groq.com/openai/v1/audio/transcriptions', {
      method: 'POST', headers: { authorization: `Bearer ${key}` }, body: form, signal: AbortSignal.timeout(CHECK_TIMEOUT_MS), redirect: 'error',
    });
    await response.body?.cancel();
    // 429: the key is valid, only the free limit is used up for now.
    return response.ok || response.status === 429 ? { ok: true } : { ok: false, code: reason(response.status) };
  } catch { return { ok: false, code: 'network' }; }
}

export async function checkFish({ key, voiceId, model, fetcher = fetch }) {
  if (voiceId && !validFishVoiceId(voiceId)) return { ok: false, code: 'bad_request' };
  try {
    await createFishTts({ key, voiceId, model, fetcher, defaultVoice: true })('Voice check.', 1, 'mp3', CHECK_TIMEOUT_MS);
    return { ok: true };
  } catch (err) {
    const status = Number(/^http_(\d{3})$/.exec(err?.code)?.[1]);
    return status === 429 ? { ok: true } : { ok: false, code: reason(status) };
  }
}
