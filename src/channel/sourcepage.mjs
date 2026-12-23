// Text of the original source (the page behind <required_link>), so advice in a post rests on real content.
// Best effort: any failure returns '' and the post is written without it.
import { publicFetch, readPublicPage } from '../public-fetch.mjs';

const TIMEOUT_MS = 6000;
const MAX_CHARS = 4000;
const MAX_BYTES = 600 * 1024;
const MIRRORS = ['api.fxtwitter.com', 'api.vxtwitter.com'];

const hostOf = (u) => { try { return new URL(u).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; } };
const clip = (s) => String(s ?? '').replace(/[ \t]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, MAX_CHARS);

const SKIPPED = new Set(['script', 'style', 'noscript', 'svg', 'head']);
const BREAK = /^(\/(p|div|li|h[1-6]|tr|br)|br)$/;

// One pass: the page is written by a stranger, and a pattern that rescans it at every "<" could stop the whole bot for minutes.
export function htmlToText(html) {
  const src = String(html);
  const unclosed = new Set();
  let out = '';
  let at = 0;
  while (at < src.length) {
    const open = src.indexOf('<', at);
    const end = open < 0 ? -1 : src.indexOf('>', open);
    if (end < 0) { out += src.slice(at); break; }
    out += src.slice(at, open);
    at = end + 1;
    const tag = /^\/?[a-z][a-z0-9]*/i.exec(src.slice(open + 1, open + 20))?.[0].toLowerCase() || '';
    if (SKIPPED.has(tag) && !unclosed.has(tag)) {
      const close = new RegExp(`</${tag}>`, 'gi');
      close.lastIndex = at;
      if (close.test(src)) at = close.lastIndex; else unclosed.add(tag);
    }
    out += BREAK.test(tag) ? '\n' : ' ';
  }
  return clip(out
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&'));
}

/** The first complete element with one of these names, tags included; '' when there is none. */
export function firstElement(html, names) {
  let best = null;
  for (const name of names) {
    const start = html.search(new RegExp(`<${name}[\\s>]`, 'i'));
    if (start < 0 || (best && best.start < start)) continue;
    const close = new RegExp(`</${name}>`, 'gi');
    close.lastIndex = start;
    if (close.test(html)) best = { start, end: close.lastIndex };
  }
  return best ? html.slice(best.start, best.end) : '';
}

// x.com / twitter.com status -> public mirrors that return JSON (fxtwitter first, vxtwitter as a fallback).
function tweetMirrors(url) {
  const m = new URL(url).pathname.match(/^\/([^/]+)\/status\/(\d+)/);
  if (!m) return [];
  return MIRRORS.map((h) => `https://${h}/${m[1]}/status/${m[2]}`);
}
function tweetText(json) {
  const t = json?.tweet ?? json;
  const own = t?.text ?? '';
  const quoted = t?.quote?.text ? `\nQuoted: ${t.quote.text}` : '';
  const who = t?.author?.screen_name || t?.user_screen_name || '';
  return own ? clip(`${who ? `@${who}: ` : ''}${own}${quoted}`) : '';
}

const get = (fetchImpl, url, signal) => readPublicPage(url, { fetchImpl, signal, accept: 'application/json,text/html;q=0.9,*/*;q=0.5', maxBytes: MAX_BYTES });

export async function fetchSourcePage(url, { fetchImpl = publicFetch, timeoutMs = TIMEOUT_MS } = {}) {
  try {
    if (!/^https?:\/\//i.test(url || '') || typeof fetchImpl !== 'function') return '';
    const host = hostOf(url);
    if (/^(t\.me|telegram\.me|telegra\.ph)$/.test(host)) return '';
    const signal = AbortSignal.timeout(timeoutMs);
    if (/^(x|twitter|mobile\.twitter)\.com$/.test(host)) {
      for (const api of tweetMirrors(url)) {
        try { const out = tweetText(JSON.parse(await get(fetchImpl, api, signal))); if (out) return out; } catch { /* next mirror */ }
      }
      return '';
    }
    return htmlToText(await get(fetchImpl, url, signal));
  } catch { return ''; }
}
