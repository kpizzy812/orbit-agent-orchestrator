// Pure text helpers for the channel assistant: Telegram-HTML sanitising, link handling, short summaries.
// A model reply is data: it is reduced to a small, safe subset of Telegram HTML before it is ever shown or posted.

export const POST_LIMIT = 4096;
const TAGS = new Set(['a', 'b', 'strong', 'i', 'em', 'u', 's', 'code', 'pre', 'blockquote']);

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
export function sanitizeHtml(html, { allowedHrefs = null } = {}) {
  const out = [];
  const stack = [];
  let rest = String(html ?? '').replace(/\r/g, '');
  const re = /<(\/?)([a-zA-Z][\w-]*)((?:\s+[^<>]*?)?)\s*>/g;
  let last = 0;
  const text = (chunk) => out.push(chunk.replace(/&(?!(?:amp|lt|gt|quot|#\d{1,6}|#x[0-9a-f]{1,6});)/gi, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'));
  for (let m; (m = re.exec(rest));) {
    text(rest.slice(last, m.index));
    last = re.lastIndex;
    const [, closing, rawName, attrs] = m;
    const name = rawName.toLowerCase();
    const tag = { strong: 'b', em: 'i' }[name] || name;
    if (!TAGS.has(name)) continue;                       // unknown tag: drop the tag, keep the text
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
  return out.join('').replace(/<(a[^>]*|b|i|u|s|code|pre|blockquote)>(\s*)<\/\1\b[^>]*>/g, '$2').trim();
}

export function plainText(html) {
  return unescapeHtml(String(html ?? '').replace(/<[^>]*>/g, ''));
}

// Telegram limits a message by its visible characters, not by markup.
export const visibleLength = (html) => plainText(html).length;

// No long dashes in the author's voice, no wall of blank lines. Applied to text only, never inside a tag.
export function polish(html, replacements = []) {
  return String(html ?? '').split(/(<[^>]*>)/).map((part) => {
    if (part.startsWith('<')) return part;
    let s = part.replace(/\s*[—–]\s*/g, ' - ');
    for (const [re, to] of replacements) s = s.replace(re, to);
    return s;
  }).join('').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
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
