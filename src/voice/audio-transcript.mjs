import fs from 'node:fs';
import { Readable } from 'node:stream';

const MIME = { '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.opus': 'audio/ogg', '.wav': 'audio/wav', '.webm': 'audio/webm', '.m4a': 'audio/mp4', '.mp4': 'audio/mp4' };

export function audioMime(filePath) {
  const dot = filePath.lastIndexOf('.');
  return MIME[dot < 0 ? '' : filePath.slice(dot).toLowerCase()] || null;
}

// One transcription path for every audio the bot receives as a file (forwarded voice/audio in
// batches, etc.): the fast STT API when it accepts the format/size, otherwise the same agent-based
// fallback that direct voice messages use. Returns trimmed text or null; never throws.
export function createAudioTranscriber({ stt, fallback, readFile = fs.promises.readFile }) {
  // `allowed` is asked again before every upload: speech recognition is a cloud service (and so is the agent fallback).
  return async function transcribe(filePath, { allowed = () => true } = {}) {
    const mime = audioMime(filePath);
    if (stt && mime && allowed()) {
      try {
        const body = await readFile(filePath);
        const req = Object.assign(Readable.from([body]), { headers: { 'content-type': mime } });
        const { text } = await stt(req, { allowed });
        if (text?.trim()) return text.trim();
      } catch { /* oversize / unsupported / API error: use fallback */ }
    }
    if (!allowed()) return null;
    try { return (await fallback?.(filePath))?.trim() || null; } catch { return null; }
  };
}
