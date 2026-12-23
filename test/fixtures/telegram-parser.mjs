// The part of Telegram's HTML rules that matters here: known tags only, properly nested and closed. Returns the complaint or null.
export function telegramRefuses(text) {
  const open = [];
  for (const m of String(text).matchAll(/<(\/?)([^\s>]*)[^>]*>?/g)) {
    if (!/^(b|strong|i|em|u|ins|s|strike|del|span|a|code|pre|blockquote|tg-spoiler|tg-emoji)$/.test(m[2])) return `Unsupported start tag "${m[2]}"`;
    if (!m[1]) open.push(m[2]);
    else if (open.pop() !== m[2]) return `Unmatched end tag "${m[2]}"`;
  }
  return open.length ? `Can't find end tag for "${open.at(-1)}"` : null;
}
