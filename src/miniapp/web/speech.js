import { data, t } from './i18n.js';

// Match only complete, context-free fragments. Short commands and answers count.
export function isSpeechNoise(text) {
  const words = text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim().split(' ');
  const noise = data('speech.noise', /^(?:a+h+|o+h+|u+h+|u+m+|e+r+m*|h+m+|m+|sigh|noise|cough|silence)$/u);
  return words.length <= 2 && words.every(word => noise.test(word));
}

// A decimal/version can arrive as "3." followed by "14" in another frame.
// Return a UTF-16 offset so the reader can advance its cursor with slice().
export function sentenceEnd(text, done) {
  const match = /[.!?…][»”"]*(?=\s|$)|\n/u.exec(text);
  if (!match || (!done && match.index === text.length - 1 && /\d\.$/.test(text))) return 0;
  return match.index + match[0].length;
}

const secretCache = new Map();
function secretRe() {
  const words = data('speech.secretWords', 'token|secret|password|api[_-]?key');
  if (!secretCache.has(words)) {
    secretCache.set(words, new RegExp(`(?:Bearer\\s+|(?:\\b[\\w-]+[_-])?(?:${words})["']?\\s*[:=]\\s*(?:Bearer\\s+)?)(?:"[^"\\n]*(?:"|$)|'[^'\\n]*(?:'|$)|\\S+)`, 'gim'));
  }
  return secretCache.get(words);
}

function spokenLine(line) {
  // Keep the microphone until list/quote prefixes have been stripped. It
  // suppresses the entire line only at its start, including after an answer.
  line = line.replace(/(?!🎤|🎙)[\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}‍️⃣]/gu, ' ')
    .replace(/(?:---+|===+|~~+|##+)/g, ' ')
    .replace(/^(?:\s*(?:>|#(?=\s)|[—–•]|[-+](?=\s)|\d{1,3}[.)](?=\s)|\[[ xX]\](?=\s)))+/u, '')
    .trim();
  if (data('speech.skipLine', /^(?:🎤|🎙|Lesson:|MEMORY\s|Reflection:)/iu).test(line)) return '';
  // Table separators have no words; keep the contents, not the pipes.
  return line.split('|').map(cell => cell.trim()).filter(cell => /[\p{L}\p{N}]/u.test(cell)).join(', ')
    .replace(/([.!?…]), /gu, '$1 ').replace(/[🎤🎙]/gu, ' ')
    .replace(/\s+/gu, ' ').replace(/ +([.,!?;:…])/gu, '$1').trim();
}

// Shared by the call client and Node. Always pass the cumulative answer, not
// individual tokens: an unfinished fence, link or microphone line can span frames.
export function speechText(value, { partial = false, limit } = {}) {
  let text = String(value ?? '').replace(/\r\n?/g, '\n').replace(/\0/g, '');
  if (/\[QUIET\]/i.test(text)) return '';

  text = text
    .replace(/(```|~~~)[\s\S]*?(?:\1|$)/g, ' ')
    .replace(/<pre\b[^>]*>[\s\S]*?(?:<\/pre>|$)/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/?(?:a|b|i|u|s|strong|em|del|code|blockquote|span)\b[^>]*(?:>|$)/gi, '')
    // Keep the readable label, never the destination (even before its closing parenthesis).
    .replace(/!?\[([^\[\]\n]*)\]\((?:[^()\n]|\([^()\n]*\))*(?:\)|\([^()\n]*$|$)/gm, '$1')
    .replace(/`+|\\(?=[*_~])/g, '')
    .replace(/(\d)[ \t]*\*[ \t]*(?=\d)/g, `$1${data('speech.times', ' times ')}`)
    .replace(/\*+/g, '')
    .replace(/(^|[\s(«“"'])_+(?=\S)|([^\s_])_+(?=[\s.,!?:;…»”"')]|$)/gu, '$1$2');

  // Don't commit punctuation from an unfinished label or ordered list marker.
  if (partial) text = text.replace(/!?\[[^\[\]\n]*\]?$|^\s*\d{1,3}\.$/g, match =>
    [t('[hidden]'), t('[link]'), '[hidden]'].includes(match) ? match : '');

  // Preserve sentence boundaries, but don't treat a dot inside an unfinished
  // URL or token as the end of the spoken sentence.
  const mask = marker => (raw, at, source) => marker +
    (partial && at + raw.length === source.length ? '' : raw.match(/[.,!?;:…]+$/u)?.[0] || '');
  text = text
    .replace(/(?:https?:\/\/|www\.)[^\s|]*/gi, mask(t('[link]')))
    .replace(secretRe(), mask(t('[hidden]')))
    .replace(/\b(?:sk-|gsk_|gh[pousr]_|github_pat_)[\w-]+|[\w-]{32,}/g, t('[hidden]'))
    .split('\n').map(spokenLine).filter(Boolean).join('\n');
  return text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '');
}
