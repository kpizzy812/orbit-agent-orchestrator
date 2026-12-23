// Pure text helpers for the channel assistant: Telegram-HTML sanitising, link handling, short summaries.
// A model reply is data: it is reduced to a small, safe subset of Telegram HTML before it is ever shown or posted.

export const POST_LIMIT = 4096;
const TAGS = new Set(['a', 'b', 'strong', 'i', 'em', 'u', 's', 'code', 'pre', 'blockquote']);
// Rich Messages: blocks as well. `footer` is never taken from a model, the footer setting adds it; `img` is added for the cover only.
const RICH_TAGS = new Set([...TAGS, 'h1', 'h2', 'h3', 'p', 'ul', 'ol', 'li', 'table', 'tr', 'th', 'td', 'details', 'summary', 'hr', 'br']);
const VOID = new Set(['hr', 'br']);

export const escapeHtml = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escapeAttr = (s) => escapeHtml(s).replace(/"/g, '&quot;');

export function unescapeHtml(s) {
  return String(s ?? '').replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (_, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", nbsp: ' ' })[e]);
}

// Same link, different spelling: no tracking parameters, fragment, trailing slash or "www.".
export function canonicalUrl(raw) {
  try {
    const u = new URL(String(raw).trim());
    if (!/^https?:$/.test(u.protocol)) return '';
    for (const key of [...u.searchParams.keys()]) if (/^(utm_|fbclid|gclid|ref$|ref_|igshid|mc_)/i.test(key)) u.searchParams.delete(key);
    u.hash = '';
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    const path = u.pathname.replace(/\/+$/, '');
    const query = u.searchParams.toString();
    return `${host}${path}${query ? `?${query}` : ''}`;
  } catch { return ''; }
}

const decodeAttr = (v) => unescapeHtml(v.replace(/^["']|["']$/g, ''));

// Keep only <a href>, <b>, <i>, <u>, <s>, <code>, <pre>, <blockquote>. Links must be http(s) and, when `allowedHrefs`
// is given (a Set of canonical urls), must point at one of them: an invented link is unwrapped to its plain text.
// Stray "<" and "&" are escaped, unclosed tags are closed, empty pairs are dropped.
export function sanitizeHtml(html, { allowedHrefs = null, rich = false } = {}) {
  const allowed = rich ? RICH_TAGS : TAGS;
  const out = [];
  const stack = [];
  let rest = String(html ?? '').replace(/\r/g, '').replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '');
  const re = /<(\/?)([a-zA-Z][\w-]*)((?:\s+[^<>]*?)?)\s*\/?>/g;
  let last = 0;
  const text = (chunk) => out.push(chunk.replace(/&(?!(?:amp|lt|gt|quot|#\d{1,6}|#x[0-9a-f]{1,6});)/gi, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'));
  for (let m; (m = re.exec(rest));) {
    text(rest.slice(last, m.index));
    last = re.lastIndex;
    const [, closing, rawName, attrs] = m;
    const name = rawName.toLowerCase();
    const tag = { strong: 'b', em: 'i' }[name] || name;
    if (!allowed.has(name)) continue;                    // unknown tag: drop the tag, keep the text
    if (VOID.has(name)) { if (!closing) out.push(`<${name}/>`); continue; }
    if (closing) {
      const at = stack.map((s) => s.tag).lastIndexOf(tag);
      if (at < 0) continue;
      while (stack.length > at + 1) { const open = stack.pop(); if (open.keep) out.push(`</${open.tag}>`); }
      const open = stack.pop();
      if (open.keep) out.push(`</${open.tag}>`);
      continue;
    }
    if (tag === 'a') {
      const href = /\bhref\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/i.exec(attrs)?.[1];
      const url = href ? decodeAttr(href) : '';
      const canon = /^https?:\/\//i.test(url) ? canonicalUrl(url) : '';
      const ok = canon && (!allowedHrefs || allowedHrefs.has(canon));
      stack.push({ tag, keep: Boolean(ok) });
      if (ok) out.push(`<a href="${escapeAttr(url)}">`);
    } else {
      stack.push({ tag, keep: true });
      out.push(`<${tag}>`);
    }
  }
  text(rest.slice(last));
  while (stack.length) { const open = stack.pop(); if (open.keep) out.push(`</${open.tag}>`); }
  const joined = out.join('');
  if (!rich) return joined.replace(/<(a[^>]*|b|i|u|s|code|pre|blockquote)>(\s*)<\/\1\b[^>]*>/g, '$2').trim();
  let prev;
  let res = joined;
  do { prev = res; res = res.replace(/<(a[^>]*|b|i|u|s|code|pre|blockquote|h[123]|p|li|summary|td|th)>(\s*)<\/\1\b[^>]*>/g, '$2'); } while (res !== prev);
  return res.replace(/<(ul|ol|tr|table|details)>\s*<\/\1>/g, '').trim();
}

// Does the html carry at least one link whose canonical form is in `urls` (a Set)?
export const hasLink = (html, urls) => [...String(html ?? '').matchAll(/<a\s[^>]*href="([^"]+)"/gi)].some((m) => urls.has(canonicalUrl(unescapeHtml(m[1]))));

export function plainText(html) {
  return unescapeHtml(String(html ?? '').replace(/<\/(?:p|h[123]|li|tr|summary|footer|details|blockquote)>|<(?:br|hr)\s*\/?>/gi, '\n').replace(/<[^>]*>/g, '').replace(/\n{3,}/g, '\n\n').replace(/^\n+|\n+$/g, ''));
}

// Telegram limits a message by its visible characters, not by markup.
export const visibleLength = (html) => plainText(html).length;

// Long dash (U+2014) and en dash (U+2013) are banned in channel posts. In text only (never code, pre or a tag):
// between digits an en dash is a range hyphen; at the start of a line or block it is dropped (list marker);
// elsewhere " - " becomes a comma, or just a space after punctuation.
const DASH = '[\\u2014\\u2013]';
const BLOCK_OPEN = /^<(?:p|li|h[1-6]|td|th|summary|blockquote|br|hr|ul|ol|tr|table|details)\b[^>]*>$/i;
export function stripDashes(s, atStart = false) {
  let out = String(s ?? '')
    .replace(new RegExp(`(\\d)\\s*${DASH}\\s*(?=\\d)`, 'g'), '$1-')
    .replace(new RegExp(`(\\n)[ \\t]*${DASH}+[ \\t]*`, 'g'), '$1');
  if (atStart) out = out.replace(new RegExp(`^\\s*${DASH}+\\s*`), '');
  return out
    .replace(new RegExp(`\\s*${DASH}+\\s*(?=[.,;:!?)\\]]|$)`, 'g'), '')
    .replace(new RegExp(`([,;:.!?(])\\s*${DASH}+\\s*`, 'g'), '$1 ')
    .replace(new RegExp(`\\s*${DASH}+\\s*`, 'g'), ', ');
}

// No wall of blank lines; the persona's `replace` rules; no long dashes. Applied to text only, never inside a tag.
export function polish(html, replacements = []) {
  let raw = 0;      // depth inside <code>/<pre>: left untouched
  let prev = '';
  return String(html ?? '').split(/(<[^>]*>)/).map((part) => {
    if (part.startsWith('<')) {
      const m = /^<(\/?)(code|pre)\b/i.exec(part);
      if (m) raw = Math.max(0, raw + (m[1] ? -1 : 1));
      prev = part;
      return part;
    }
    if (raw) return part;
    let s = part;
    for (const [re, to] of replacements) s = s.replace(re, to);
    s = stripDashes(s, !prev || BLOCK_OPEN.test(prev));
    if (part) prev = '';
    return s;
  }).join('').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

// The owner wants no "Source: ..." lines or link tails: a source is a hyperlink on a word of the sentence itself.
// A model that adds one anyway (label with or without a link, or a bare link anchored on the label) is cleaned up.
const SRC_LABEL = '(?:sources?|src|via|link|\\u0438\\u0441\\u0442\\u043e\\u0447\\u043d\\u0438\\u043a\\p{L}*|\\u0441\\u0441\\u044b\\u043b\\u043a\\p{L}*)';
const SRC_PATTERNS = [
  new RegExp(`\\s*[\\[(]?\\s*${SRC_LABEL}\\s*:\\s*(?:<a\\b[^>]*>[^<]*<\\/a>|https?:\\/\\/[^\\s<]+)?\\s*[\\])]?`, 'giu'),
  new RegExp(`\\s*[\\[(]?\\s*<a\\b[^>]*>\\s*${SRC_LABEL}\\s*<\\/a>\\s*[\\])]?`, 'giu'),
];
export function stripSourceTail(html) {
  let s = String(html ?? '');
  for (const re of SRC_PATTERNS) s = s.replace(re, '');
  return s.replace(/<p>\s*[()[\]|\u00b7\u2014-]*\s*<\/p>\s*/g, '').replace(/\s+(<\/p>)/g, '$1').trim();
}

// A model that ignores "no code fences / no preamble" is cleaned up instead of rejected.
export function stripModelWrapper(raw) {
  let s = String(raw ?? '').trim();
  const fence = /^```[a-z]*\n([\s\S]*?)\n```$/i.exec(s);
  if (fence) s = fence[1].trim();
  return s.replace(/^(?:here(?:'s| is)[^\n]*:|post:|draft:)\s*\n+/i, '').trim();
}

// First sentences of a source post, enough to decide "interesting or not".
export function summarize(text, max = 320) {
  const flat = String(text ?? '').replace(/\s*\n+\s*/g, ' ').replace(/\s{2,}/g, ' ').trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max);
  const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
  if (end > max * 0.55) return cut.slice(0, end + 1);
  const space = cut.lastIndexOf(' ');
  return `${cut.slice(0, space > max * 0.6 ? space : max).trim()}…`;
}

// Telegram channels and posts relay news, they are never its primary source: such a link is not asked for and not inserted.
export function isTelegramLink(url) {
  if (/^tg:/i.test(String(url))) return true;
  try { return /(^|\.)(t\.me|telegram\.me|telegram\.dog|telegra\.ph)$/i.test(new URL(url).hostname.replace(/\.$/, '')); } catch { return false; }
}
export const stripTelegramUrls = (s) => String(s ?? '').replace(/https?:\/\/[^\s<>"')\]]+/gi, (u) => (isTelegramLink(u) ? '' : u)).replace(/[ \t]{2,}/g, ' ').trim();

export const stripUrls = (s) => String(s ?? '').replace(/https?:\/\/\S+/g, '').replace(/\s{2,}/g, ' ').trim();


// A message the owner typed in Telegram -> Telegram HTML. Formatting arrives as entities (offsets in UTF-16 units,
// which is what JS strings use). A message with no entities but literal tags is treated as HTML source.
export function messageToHtml(text, entities = []) {
  const src = String(text ?? '');
  const open = { bold: 'b', italic: 'i', underline: 'u', strikethrough: 's', code: 'code', pre: 'pre', blockquote: 'blockquote', expandable_blockquote: 'blockquote' };
  const marks = [];
  for (const e of entities || []) {
    if (e.type === 'text_link' && e.url) marks.push({ at: e.offset, end: e.offset + e.length, open: `<a href="${escapeAttr(e.url)}">`, close: '</a>' });
    else if (e.type === 'url') marks.push({ at: e.offset, end: e.offset + e.length, open: `<a href="${escapeAttr(src.slice(e.offset, e.offset + e.length))}">`, close: '</a>' });
    else if (open[e.type]) marks.push({ at: e.offset, end: e.offset + e.length, open: `<${open[e.type]}>`, close: `</${open[e.type]}>` });
  }
  if (!marks.length) return /<\/?[a-z][^>]*>/i.test(src) ? sanitizeHtml(src) : escapeHtml(src).trim();
  const cuts = [...new Set([0, src.length, ...marks.flatMap((m) => [m.at, m.end])])].filter((n) => n >= 0 && n <= src.length).sort((a, b) => a - b);
  let out = '';
  const stack = [];
  for (let i = 0; i < cuts.length; i++) {
    const pos = cuts[i];
    for (let k = stack.length - 1; k >= 0; k--) if (stack[k].end <= pos) out += stack.splice(k, 1)[0].close;
    for (const m of marks.filter((x) => x.at === pos).sort((a, b) => b.end - a.end)) { out += m.open; stack.push(m); }
    if (i < cuts.length - 1) out += escapeHtml(src.slice(pos, cuts[i + 1]));
  }
  return sanitizeHtml(out);
}

// Telegram renders consecutive <p> blocks without a gap, so a post gets an explicit blank line between paragraphs, like the
// owner's own posts. Applied once, when the post is composed, so the preview, the bot and the userbot send the same HTML.
export const PARAGRAPH_GAP = '<p><br/></p>';
export const spaceParagraphs = (html) => String(html ?? '').replace(/<\/p>\s*(?=<p>)/g, `</p>${PARAGRAPH_GAP}`);

// A cover goes under the first heading when the post opens with one, otherwise on top.
export const COVER_TAG = '<img src="tg://photo?id=cover"/>';
export function withCover(html) {
  const m = /^\s*<h1>[\s\S]*?<\/h1>/.exec(html);
  return m ? `${m[0]}\n${COVER_TAG}${html.slice(m[0].length)}` : `${COVER_TAG}\n${html}`;
}
