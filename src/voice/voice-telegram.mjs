import { t } from '../i18n.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

const MIME = { '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.opus': 'audio/ogg', '.m4a': 'audio/mp4', '.mp4': 'audio/mp4', '.webm': 'audio/webm', '.wav': 'audio/wav' };
const MAX_BYTES = 512000;       // one STT request (voice-stt.mjs limit)
const MAX_SECONDS = 900;        // longest accepted voice message: 15 min
const CHUNK_SECONDS = 120;      // 16 kbps mono Opus: ~240 KB per chunk, far below MAX_BYTES
const MAX_CHUNKED_CHARS = 40000;

// Long recordings are re-encoded to small mono Opus chunks so each fits one STT request.
async function splitAudio(file, dir) {
  const { stdout } = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { timeout: 20000 });
  const duration = Number.parseFloat(stdout);
  if (!(duration > 0)) throw Error('no duration');
  if (duration > MAX_SECONDS) return { tooLong: true };
  await run('ffmpeg', ['-v', 'error', '-nostdin', '-i', file, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'libopus', '-b:a', '16k',
    '-f', 'segment', '-segment_time', String(CHUNK_SECONDS), '-reset_timestamps', '1', path.join(dir, 'chunk%03d.ogg')], { timeout: 120000 });
  return { chunks: fs.readdirSync(dir).filter(n => n.startsWith('chunk')).sort().map(n => path.join(dir, n)) };
}

// The provider refused the key itself (revoked, mistyped): the caller offers to replace it.
const rejectedKey = () => ({ text: null, error: t('The speech recognition service rejected the saved key.'), final: false, rejected: true });

// Transcribes a downloaded Telegram voice file with the already configured Orbit STT.
// Returns { text } on success, or { text: null, error, final } where final=true means
// "do not try other transcribers" (limits are reported to the user, never truncated).
export async function transcribeTelegramVoice(file, transcribe) {
  const type = MIME[path.extname(file).toLowerCase()];
  if (!type) return { text: null, error: null };
  let bytes;
  try {
    if (fs.statSync(file).size > MAX_BYTES) return await transcribeLong(file, transcribe);
    bytes = fs.readFileSync(file);
  } catch { return { text: null, error: null }; }
  const req = { headers: { 'content-type': type }, async *[Symbol.asyncIterator]() { yield bytes; } };
  try {
    const result = await transcribe(req, { full: true });
    if (result.tooLong) return { text: null, final: true, error: t('The transcript is longer than 4000 characters — send a shorter one.') };
    if (!result.text) return { text: null, error: t('Speech was not recognized.') };
    return { text: result.text };
  } catch (err) {
    if (err?.status === 413) return { text: null, error: t('The voice message is too long.'), final: true };
    if (err?.rejected) return rejectedKey();
    const error = err?.status === 503 ? t('Recognition is disabled.') : t('Could not recognize the speech.');
    return { text: null, error, final: false };
  }
}

async function transcribeLong(file, transcribe) {
  let dir;
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgvoice-split-'));
    const split = await splitAudio(file, dir);
    if (split.tooLong) return { text: null, final: true, error: t('The voice message is longer than 15 minutes — send a shorter one.') };
    const texts = [];
    for (const chunk of split.chunks) {
      const bytes = fs.readFileSync(chunk);
      const req = { headers: { 'content-type': 'audio/ogg' }, async *[Symbol.asyncIterator]() { yield bytes; } };
      let result;
      try { result = await transcribe(req, { full: true }); }
      catch (err) {
        if (err?.status === 400) continue; // a silent or tiny tail chunk
        throw err;
      }
      if (result.text) texts.push(result.text.trim());
    }
    const text = texts.join(' ').trim();
    if (!text) return { text: null, error: t('Speech was not recognized.') };
    if (text.length > MAX_CHUNKED_CHARS) return { text: null, final: true, error: t('The transcript is too long — send a shorter one.') };
    return { text };
  } catch (err) {
    if (err?.rejected) return rejectedKey();
    if (err?.status === 503) return { text: null, error: t('Recognition is disabled.'), final: false };
    return { text: null, error: t('Could not recognize the speech.'), final: false };
  } finally {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
}
