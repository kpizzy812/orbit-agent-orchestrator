// A CLI's own service message ("you hit your limit", "please run /login") must never be taken for the model's words.
// The runners decide by the structured result of the CLI (exit code, error flag, events); this text check is the second
// line, and the only one left for a text that was stored earlier (an old channel draft).
import { isLimitLine } from '../bot/limit-queue.mjs';

const MAX = 400; // a service message is short; a longer text merely mentions limits or errors
const SERVICE = /^(?:api error\b|failed to authenticate\b|invalid api key\b|invalid authentication\b|not logged in\b|please run \/login|oauth (?:access )?token\b[^\n]{0,60}(?:expired|revoked|invalid)|credit balance is too low|error: (?:reached max turns|not logged in|authentication)|authentication (?:failed|required)\b|unexpected status \d{3}\b|stream disconnected before completion|resource_exhausted\b|claude ai usage limit reached)/i;

export function cliTextFailure(text) {
  const s = String(text ?? '').replace(/^[\s\u26a0\ufe0f]+/u, '').trim();
  if (!s || s.length > MAX) return false;
  if (isLimitLine(s) || SERVICE.test(s)) return true;
  return !s.includes('\n') && /·\s*please run \/login\b/i.test(s);
}
