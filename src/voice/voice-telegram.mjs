import { t } from '../i18n.mjs';
import fs from 'node:fs';
import path from 'node:path';

const MIME = { '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.opus': 'audio/ogg', '.m4a': 'audio/mp4', '.mp4': 'audio/mp4', '.webm': 'audio/webm', '.wav': 'audio/wav' };
const MAX_BYTES = 512000;

// Transcribes a downloaded Telegram voice file with the already configured Orbit STT.
// Returns { text } on success, or { text: null, error, final } where final=true means
// "do not try other transcribers" (limits are reported to the user, never truncated).
export async function transcribeTelegramVoice(file, transcribe) {
  const type = MIME[path.extname(file).toLowerCase()];
  if (!type) return { text: null, error: null };
  let bytes;
  try {
    if (fs.statSync(file).size > MAX_BYTES) return { text: null, final: true, error: t('The voice message is over 500 KB — send a shorter one.') };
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
    const error = err?.status === 503 ? t('Recognition is disabled.') : t('Could not recognize the speech.');
    return { text: null, error, final: false };
  }
}
