import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import { isPublicAddress, isPublicHost, publicFetch, publicLookup, readPublicPage } from '../src/public-fetch.mjs';
import { firstElement, htmlToText } from '../src/channel/sourcepage.mjs';
import { fetchWebPage } from '../src/channel/intake.mjs';

const page = (text, status = 200, headers = {}) => ({ ok: status < 300, status, headers: new Headers(headers), text: async () => text });

test('inside addresses are recognised in every spelling', () => {
  for (const url of ['http://localhost/', 'http://localhost./', 'http://a.localhost/', 'http://db/', ...['local', 'internal'].map((zone) => `http://nas.${zone}/`), 'http://127.0.0.1/', `http://${127 * 2 ** 24 + 1}/`, 'http://0x7f.1/',
    'http://10.0.0.1/', 'http://100.64.0.1/', 'http://169.254.169.254/latest/meta-data', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/', 'file:///etc/passwd', 'nonsense']) {
    assert.equal(isPublicHost(url), false, url);
  }
  for (const url of ['https://example.org/a', 'http://93.184.215.14/', 'https://sub.example.org./']) assert.equal(isPublicHost(url), true, url);
  for (const ip of ['::1', '::ffff:10.0.0.1', 'fc00::1', 'fe80::1', '64:ff9b::a00:1', '2002:7f00:1::', '224.0.0.1', '255.255.255.255', 'x']) assert.equal(isPublicAddress(ip), false, ip);
  for (const ip of ['1.1.1.1', '172.32.0.1', '2606:4700::1111']) assert.equal(isPublicAddress(ip), true, ip);
});

test('a public name that resolves inside the network is refused at the connection', async () => {
  const answers = (list) => (host, options, done) => done(null, list);
  const ask = (list, options) => new Promise((resolve) => publicLookup('evil.example', options, (...a) => resolve(a), answers(list)));
  assert.equal((await ask([{ address: '127.0.0.1', family: 4 }], {}))[0].code, 'EPRIVATE');
  assert.deepEqual(await ask([{ address: '10.0.0.1', family: 4 }, { address: '1.1.1.1', family: 4 }], {}), [null, '1.1.1.1', 4]);
  assert.deepEqual(await ask([{ address: '1.1.1.1', family: 4 }], { all: true }), [null, [{ address: '1.1.1.1', family: 4 }]]);
  // The socket really asks this lookup: nothing listens to a request that never leaves.
  await assert.rejects(publicFetch('http://evil.example/', { lookup: (h, o, done) => publicLookup(h, o, done, answers([{ address: '127.0.0.1', family: 4 }])) }), { code: 'EPRIVATE' });
});

test('every redirect is checked, and the owner sees the honest reason', async () => {
  const asked = [];
  const to = (location) => async (url, options) => { asked.push(url); assert.equal(options.redirect, 'manual'); return url.endsWith('/start') ? page('', 302, { location }) : page('<title>Fine</title>'); };
  assert.deepEqual(await fetchWebPage('https://example.org/start', { fetchImpl: to('http://169.254.169.254/latest') }), { ok: false, reason: 'private_host' });
  assert.deepEqual(asked, ['https://example.org/start']);
  assert.equal((await fetchWebPage('https://example.org/start', { fetchImpl: to('/next') })).title, 'Fine');
  await assert.rejects(readPublicPage('https://example.org/start', { fetchImpl: async () => page('', 302, { location: '/start' }), maxBytes: 10 }), /too many redirects/);
});

test('the built-in client unpacks the page and stops reading at the limit', async () => {
  let closed;
  const done = new Promise((resolve) => { closed = resolve; });
  const server = http.createServer((req, res) => {
    if (req.url === '/zip') return res.writeHead(200, { 'content-encoding': 'gzip' }).end(zlib.gzipSync('hello'));
    res.on('close', closed);
    const more = () => { while (!res.destroyed && res.write('x'.repeat(65536))); };
    res.on('drain', more);
    more();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    const fetchImpl = (url, options) => publicFetch(url, { ...options, lookup: (h, o, cb) => (o.all ? cb(null, [{ address: '127.0.0.1', family: 4 }]) : cb(null, '127.0.0.1', 4)) });
    const read = (path) => readPublicPage(`http://example.org:${port}${path}`, { fetchImpl, maxBytes: 100_000, signal: AbortSignal.timeout(10_000) });
    assert.equal(await read('/zip'), 'hello');
    assert.equal((await read('/endless')).length, 100_000);
    await done; // the endless answer was cut, not downloaded
  } finally { server.closeAllConnections(); server.close(); }
});

test('a hostile page is parsed in one pass', async () => {
  const started = performance.now();
  for (const part of ['<script>', '<', '<title>', '<meta ', '<article>', '<svg><head>', '<meta property="og:title"']) {
    const html = part.repeat(Math.ceil(800_000 / part.length));
    htmlToText(html);
    await fetchWebPage('https://example.org/', { fetchImpl: async () => page(html) });
  }
  assert.ok(performance.now() - started < 5000, 'the old patterns needed minutes for one such page');
  assert.equal(htmlToText('<head><title>x</title></head><SCRIPT>bad()</SCRIPT><h1>A</h1>one<br>two<style>p{}</style> &lt;b&gt;'), 'A\none\ntwo <b>');
  assert.equal(htmlToText('<script>left open <b>text</b> 1 < 2'), 'left open text 1 < 2');
  assert.equal(firstElement('<main>never closed <article class="a">body</article>', ['article', 'main']), '<article class="a">body</article>');
  const meta = '<html><head><meta content="Attribute order" property="og:title"><title>Other</title></head><body><main><p>Long enough text of the page, really.</p></main></body></html>';
  assert.equal((await fetchWebPage('https://example.org/', { fetchImpl: async () => page(meta) })).title, 'Attribute order');
});
