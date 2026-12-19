// Text of the original source (the page behind <required_link>), so advice in a post rests on real content.
// Best effort: any failure returns '' and the post is written without it.
const TIMEOUT_MS = 6000;
const MAX_CHARS = 4000;
const MAX_BYTES = 600 * 1024;
const MIRRORS = ['api.fxtwitter.com', 'api.vxtwitter.com'];

const hostOf = (u) => { try { return new URL(u).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; } };
const clip = (s) => String(s ?? '').replace(/[ \t]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, MAX_CHARS);

export function htmlToText(html) {
  return clip(String(html)
    .replace(/<(script|style|noscript|svg|head)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/(p|div|li|h[1-6]|tr|br)>|<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&'));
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

async function get(fetchImpl, url, signal) {
  const res = await fetchImpl(url, { signal, redirect: 'follow', headers: { 'user-agent': 'Mozilla/5.0 (compatible; channel-bot)', accept: 'application/json,text/html;q=0.9,*/*;q=0.5' } });
  if (!res.ok) throw new Error(`http ${res.status}`);
  const text = await res.text();
  return text.slice(0, MAX_BYTES);
}

export async function fetchSourcePage(url, { fetchImpl = globalThis.fetch, timeoutMs = TIMEOUT_MS } = {}) {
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
