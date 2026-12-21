// Material the owner hands over himself (a forwarded post, a link): turning it into plain candidate fields.
// Pure helpers plus best-effort page fetching; every failure comes back as a short reason code, never as a throw.
import { htmlToText, fetchSourcePage } from './sourcepage.mjs';
import { unescapeHtml } from './text.mjs';

const TIMEOUT_MS = 8000;
const MAX_BYTES = 800 * 1024;
const TEXT_MAX = 6000;
const URL_RE = /https?:\/\/[^\s<>"')\]]+/gi;
const RESERVED = new Set(['c', 's', 'joinchat', 'addstickers', 'addemoji', 'share', 'proxy', 'socks', 'login', 'iv', 'boost', 'addlist', 'setlanguage']);

const trimUrl = (u) => String(u).replace(/[.,;:!?]+$/, '');

/** Every http(s) link of a message: the text itself and hidden text_link entities, in order, without repeats. */
export function extractUrls(text, entities = []) {
  const found = [];
  for (const e of entities || []) if (e?.type === 'text_link' && /^https?:\/\//i.test(e.url || '')) found.push(e.url);
  for (const m of String(text || '').matchAll(URL_RE)) found.push(trimUrl(m[0]));
  return [...new Set(found)];
}

/** The message text with its links removed: what is left is the owner's own words. */
export const withoutUrls = (text) => String(text || '').replace(URL_RE, ' ').replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim();

/** -> { kind: 'public' | 'private' | 'invalid', username?, chat?, msg? } for any t.me address; null when it is not Telegram at all. */
export function parseTelegramLink(raw) {
  let u;
  try { u = new URL(String(raw)); } catch { return null; }
  if (!/^(www\.)?(t\.me|telegram\.me|telegram\.dog)$/i.test(u.hostname)) return null;
  let parts = u.pathname.split('/').filter(Boolean);
  if (parts[0] === 's') parts = parts.slice(1);
  else if (parts[0] === 'c') {
    const nums = parts.slice(1);
    if (!/^\d+$/.test(nums[0] || '') || !nums.length || !/^\d+$/.test(nums.at(-1)) || nums.length < 2) return { kind: 'invalid' };
    return { kind: 'private', chat: Number(nums[0]), msg: Number(nums.at(-1)) };
  }
  const [name, ...rest] = parts;
  if (!name || RESERVED.has(name.toLowerCase()) || name.startsWith('+') || !/^[A-Za-z][\w]{3,31}$/.test(name)) return { kind: 'invalid' };
  const id = rest.at(-1);
  if (!id || !/^\d+$/.test(id)) return { kind: 'invalid' };
  return { kind: 'public', username: name, msg: Number(id) };
}

const hostOf = (u) => { try { return new URL(u).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; } };

// The server must never be pointed at its own network by a pasted link.
export function isPublicHost(url) {
  const h = hostOf(url);
  if (!h || h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal') || !h.includes('.') && !h.includes(':')) return false;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) {
    const [a, b] = h.split('.').map(Number);
    return !(a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168));
  }
  return !h.includes(':') && !h.startsWith('[');
}

async function getHtml(fetchImpl, url, timeoutMs) {
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'follow', headers: { 'user-agent': 'Mozilla/5.0 (compatible; channel-bot)', accept: 'text/html,*/*;q=0.5' } });
  if (!res.ok) throw new Error(`http ${res.status}`);
  return (await res.text()).slice(0, MAX_BYTES);
}

const attr = (html, re) => { const m = re.exec(html); return m ? unescapeHtml(m[1]).trim() : ''; };

/** Public Telegram post through its embed page. -> { ok, text, links, title, date, hasPhoto } or { ok: false, reason } */
export async function fetchPublicPost(link, { fetchImpl = globalThis.fetch, timeoutMs = TIMEOUT_MS } = {}) {
  if (typeof fetchImpl !== 'function') return { ok: false, reason: 'network' };
  let html;
  try { html = await getHtml(fetchImpl, `https://t.me/${link.username}/${link.msg}?embed=1&mode=tme`, timeoutMs); } catch (error) { return { ok: false, reason: /http 404/.test(error.message) ? 'not_found' : 'network' }; }
  if (/tgme_widget_message_error|Post not found/i.test(html) && !/tgme_widget_message_text/.test(html)) return { ok: false, reason: 'not_found' };
  const body = /<div class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>\s*(?:<div class="tgme_widget_message_(?:footer|reactions|link_preview|sticker|poll)|<a class="tgme_widget_message_(?:link_preview|date|meta))/i.exec(html)
    || /<div class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(html);
  if (!body) return { ok: false, reason: 'empty' };
  const links = [...body[1].matchAll(/<a\s[^>]*href="([^"]+)"/gi)].map((m) => unescapeHtml(m[1])).filter((u) => /^https?:\/\//i.test(u) && !/\/\/t\.me\/(?:s\/)?[^/]+\/?$/.test(u));
  const text = htmlToText(body[1].replace(/<br\s*\/?>/gi, '\n')).slice(0, TEXT_MAX);
  if (!text.trim()) return { ok: false, reason: 'empty' };
  return {
    ok: true, text, links: [...new Set(links)].slice(0, 12),
    title: attr(html, /tgme_widget_message_owner_name[^>]*>(?:<span[^>]*>)?([^<]+)/i) || link.username,
    date: attr(html, /<time[^>]*datetime="([^"]+)"/i),
    hasPhoto: /tgme_widget_message_photo_wrap/.test(html),
  };
}

/** Any other page: title and readable text. x.com goes through the mirrors of fetchSourcePage. */
export async function fetchWebPage(url, { fetchImpl = globalThis.fetch, timeoutMs = TIMEOUT_MS } = {}) {
  if (!isPublicHost(url)) return { ok: false, reason: 'private_host' };
  if (typeof fetchImpl !== 'function') return { ok: false, reason: 'network' };
  if (/^(x|twitter|mobile\.twitter)\.com$/.test(hostOf(url))) {
    const text = await fetchSourcePage(url, { fetchImpl, timeoutMs });
    return text ? { ok: true, title: '', text, links: [] } : { ok: false, reason: 'empty' };
  }
  let html;
  try { html = await getHtml(fetchImpl, url, timeoutMs); } catch (error) { return { ok: false, reason: /http (401|403|451)/.test(error.message) ? 'blocked' : /http 404|http 410/.test(error.message) ? 'not_found' : 'network' }; }
  const title = attr(html, /<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)/i) || attr(html, /<title[^>]*>([\s\S]*?)<\/title>/i);
  const desc = attr(html, /<meta[^>]+(?:property=["']og:description["']|name=["']description["'])[^>]+content=["']([^"']+)/i);
  const main = /<(article|main)[\s>][\s\S]*?<\/\1>/i.exec(html)?.[0] || html;
  let text = htmlToText(main);
  if (text.length < 120 && desc) text = `${desc}\n\n${text}`.trim();
  text = text.slice(0, TEXT_MAX);
  if (text.length < 40 && !title) return { ok: false, reason: 'empty' };
  return { ok: true, title: title.replace(/\s+/g, ' ').slice(0, 200), text: text || title, links: [] };
}
