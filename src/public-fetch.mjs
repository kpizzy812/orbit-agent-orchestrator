// Reading a page whose address was written by a stranger (a link in a post, a redirect of that page).
// The bot runs next to things the internet must not reach: cloud metadata, admin panels, databases on localhost.
// So every hop is checked by name, and the connection itself accepts only public addresses: a harmless-looking
// name that points inside the network is refused too. The size limit is applied while reading.
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import zlib from 'node:zlib';
import { pipeline } from 'node:stream';

const MAX_REDIRECTS = 5;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

const blocked = new net.BlockList();
for (const [address, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 3],
]) blocked.addSubnet(address, bits, 'ipv4');
for (const [address, bits] of [['2001::', 32], ['2001:db8::', 32], ['2002::', 16]]) blocked.addSubnet(address, bits, 'ipv6');
const global6 = new net.BlockList();
global6.addSubnet('2000::', 3, 'ipv6');

export function isPublicAddress(address) {
  const family = net.isIP(address);
  if (family === 4) return !blocked.check(address, 'ipv4');
  return family === 6 && global6.check(address, 'ipv6') && !blocked.check(address, 'ipv6');
}

const refused = () => Object.assign(new Error('the address is not public'), { code: 'EPRIVATE' });

/** The cheap check by the address text alone; the connection repeats it for the resolved address. */
export function isPublicHost(url) {
  let u;
  try { u = new URL(url); } catch { return false; }
  if (!/^https?:$/.test(u.protocol)) return false;
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  if (net.isIPv4(host)) return isPublicAddress(host);
  return host.includes('.') && !host.startsWith('[') && !/(^|\.)(localhost|local|internal|localdomain|lan|home\.arpa)$/.test(host);
}

/** dns.lookup for a socket that keeps only public addresses. */
export function publicLookup(host, options, done, resolve = dns.lookup) {
  resolve(host, { ...options, all: true }, (error, list) => {
    if (error) return done(error);
    const safe = list.filter((a) => isPublicAddress(a.address));
    if (!safe.length) return done(refused());
    return options.all ? done(null, safe) : done(null, safe[0].address, safe[0].family);
  });
}

const DECODERS = { gzip: zlib.createGunzip, deflate: zlib.createInflate, br: zlib.createBrotliDecompress };

/** One request without redirects. The built-in fetch cannot check the address it connects to, hence node:http. */
export function publicFetch(url, { signal, headers = {}, lookup = publicLookup } = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const client = target.protocol === 'https:' ? https : http;
    client.get(target, { signal, lookup, agent: false, headers: { ...headers, 'accept-encoding': 'identity' } }, (res) => {
      const decoder = DECODERS[String(res.headers['content-encoding'] || '').toLowerCase()];
      const body = decoder ? pipeline(res, decoder(), () => {}) : res;
      resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, headers: { get: (name) => res.headers[name] ?? null }, body });
    }).on('error', reject);
  });
}

async function bodyText(res, maxBytes) {
  if (!res.body?.[Symbol.asyncIterator]) return (await res.text()).slice(0, maxBytes);
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body) { // leaving the loop closes the connection
    chunks.push(chunk);
    size += chunk.length;
    if (size >= maxBytes) break;
  }
  return Buffer.concat(chunks).subarray(0, maxBytes).toString('utf8');
}

/** Text of a public page. Throws `http <status>` for an error page and code EPRIVATE for an inside address. */
export async function readPublicPage(url, { fetchImpl = publicFetch, signal, accept = '*/*', maxBytes }) {
  let at = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!isPublicHost(at)) throw refused();
    const res = await fetchImpl(at, { signal, redirect: 'manual', headers: { 'user-agent': 'Mozilla/5.0 (compatible; channel-bot)', accept } });
    const next = REDIRECTS.has(res.status) && res.headers?.get('location');
    if (!next) {
      if (res.ok) return bodyText(res, maxBytes);
      res.body?.destroy?.();
      throw new Error(`http ${res.status}`);
    }
    res.body?.destroy?.();
    at = new URL(next, at).href;
  }
  throw new Error('too many redirects');
}
