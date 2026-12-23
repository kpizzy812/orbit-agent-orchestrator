// Network layer for the toolkit: one proxy config (env or file) with rotation, HTTP via curl
// (curl speaks HTTP/HTTPS/SOCKS5 proxies natively; Node's built-in fetch has no proxy support without deps).
import fs from 'node:fs';
import { spawn } from 'node:child_process';

const SCHEME = /^(?:https?|socks4a?|socks5h?):\/\/[^\s]+$/i;

// Sources, in order: TOOLKIT_PROXIES (comma/newline separated), TOOLKIT_PROXY_FILE (one URL per line, # comments).
export function loadProxies(env = process.env) {
  const raw = [];
  if (env.TOOLKIT_PROXIES) raw.push(...env.TOOLKIT_PROXIES.split(/[\n,]+/));
  if (env.TOOLKIT_PROXY_FILE) {
    try { raw.push(...fs.readFileSync(env.TOOLKIT_PROXY_FILE, 'utf8').split('\n')); } catch { /* missing file = no proxies */ }
  }
  return raw.map((s) => s.trim()).filter((s) => s && !s.startsWith('#') && SCHEME.test(s));
}

export function redactProxy(url) {
  return String(url).replace(/\/\/[^@/]*@/, '//***@');
}

export function createProxyPool(env = process.env, now = Date.now) {
  const list = loadProxies(env);
  const badUntil = new Map();
  let i = 0;
  return {
    size: list.length,
    next() {
      for (let n = 0; n < list.length; n++) {
        const p = list[i++ % list.length];
        if ((badUntil.get(p) || 0) <= now()) return p;
      }
      return null; // none, or all in cooldown
    },
    markBad(p, ms = 120000) { if (p) badUntil.set(p, now() + ms); },
  };
}

const defaultPool = createProxyPool();
const TEXT_TYPES = /^(text\/|application\/(json|xml|xhtml|javascript|rss|atom|ld\+json))|\+xml|\+json/i;
export const MAX_DOWNLOAD = 5 * 1024 * 1024;

// -> { status, contentType, url, body (string) }
export async function httpGet(url, { headers = {}, timeoutMs = 25000, pool = defaultPool, retries = 2, maxBytes = MAX_DOWNLOAD, method = 'GET', data } = {}) {
  if (!/^https?:\/\//i.test(url)) throw new Error('Only http(s) URLs are allowed.');
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const proxy = pool.next();
    // Every proxy is cooling down: a direct request would show the server's own address to the site.
    if (pool.size && !proxy) throw lastErr || new Error('No working proxy right now; try again in a couple of minutes.');
    try {
      return await curl(url, { headers, timeoutMs, proxy, maxBytes, method, data });
    } catch (e) {
      lastErr = e;
      if (proxy) pool.markBad(proxy);
      if (!pool.size) break; // no rotation without a pool
    }
  }
  throw lastErr;
}

function curl(url, { headers, timeoutMs, proxy, maxBytes, method, data }) {
  return new Promise((resolve, reject) => {
    // -K - : options (incl. proxy credentials and auth headers) go through stdin, never through argv (visible in ps).
    const cfg = [
      `url = ${q(url)}`, 'silent', 'show-error', 'location', 'max-redirs = 5',
      `max-time = ${Math.ceil(timeoutMs / 1000)}`, 'compressed',
      `max-filesize = ${maxBytes}`, `request = ${q(method)}`,
      'write-out = "\\n%{http_code}\\t%{content_type}\\t%{url_effective}"',
      'user-agent = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36"',
    ];
    if (proxy) cfg.push(`proxy = ${q(proxy)}`);
    for (const [k, v] of Object.entries(headers)) cfg.push(`header = ${q(`${k}: ${v}`)}`);
    if (data !== undefined) cfg.push(`data = ${q(typeof data === 'string' ? data : JSON.stringify(data))}`);
    const child = spawn('curl', ['-K', '-'], { stdio: ['pipe', 'pipe', 'pipe'] });
    const chunks = []; let size = 0; let err = '';
    child.stdout.on('data', (b) => { size += b.length; if (size <= maxBytes + 4096) chunks.push(b); });
    child.stderr.on('data', (b) => { err = (err + b).slice(-500); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code) return reject(new Error(`curl failed (${code}): ${err.replace(/\/\/[^@\s/]*@/g, '//***@').trim()}`));
      const out = Buffer.concat(chunks).toString('utf8');
      const cut = out.lastIndexOf('\n');
      const [status, contentType = '', finalUrl = url] = out.slice(cut + 1).split('\t');
      const body = out.slice(0, cut);
      resolve({ status: Number(status), contentType, url: finalUrl, body, binary: Boolean(contentType) && !TEXT_TYPES.test(contentType) });
    });
    child.stdin.end(cfg.join('\n') + '\n');
  });
}
const q = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, ' ')}"`;
