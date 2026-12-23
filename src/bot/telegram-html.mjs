// The last gate before Telegram for parse_mode HTML. Telegram refuses the whole message for one unknown or unclosed
// tag, so a usage line such as "/card rule <project|*> <text>" would keep a screen from opening. Tags Telegram supports
// stay markup when they are properly nested; anything else with a "<" is shown as text. Values from outside must still
// be escaped where the text is built: this gate protects the message, it does not tell markup from data.
const TAGS = new Set(['b', 'strong', 'i', 'em', 'u', 'ins', 's', 'strike', 'del', 'span', 'a', 'code', 'pre', 'blockquote', 'tg-spoiler', 'tg-emoji', 'tg-time']);
const TOKEN = /<(\/?)([a-z][a-z0-9-]*)((?:\s+[a-z-]+(?:\s*=\s*(?:"[^"<>]*"|'[^'<>]*'|[^\s"'<>]+))?)*)\s*>|</gi;

export function safeHtml(text) {
  if (typeof text !== 'string' || !text.includes('<')) return text;
  const parts = [], open = [];
  let at = 0;
  for (const m of text.matchAll(TOKEN)) {
    parts.push(text.slice(at, m.index));
    at = m.index + m[0].length;
    const name = m[2]?.toLowerCase();
    const part = { raw: m[0], ok: false, name };
    parts.push(part);
    if (!TAGS.has(name)) continue;
    if (!m[1]) { open.push(part); continue; }
    if (m[3]) continue;
    const from = open.findLastIndex(x => x.name === name);
    if (from < 0) continue;
    open[from].ok = part.ok = true;
    open.length = from; // what was opened inside and never closed stays text
  }
  parts.push(text.slice(at));
  return parts.map(p => typeof p === 'string' ? p : p.ok ? p.raw : p.raw.replaceAll('<', '&lt;').replaceAll('>', '&gt;')).join('');
}

// Every place of a Bot API request body that carries HTML.
export function safeHtmlBody(body) {
  if (!body || typeof body !== 'object') return body;
  let out = body;
  const fix = (key, value) => { if (value !== body[key]) out = { ...out, [key]: value }; };
  if (String(body.parse_mode).toUpperCase() === 'HTML') {
    fix('text', safeHtml(body.text));
    fix('caption', safeHtml(body.caption));
  }
  if (Array.isArray(body.media)) fix('media', body.media.map(safeHtmlBody));
  else if (body.media && typeof body.media === 'object') fix('media', safeHtmlBody(body.media));
  return out;
}
