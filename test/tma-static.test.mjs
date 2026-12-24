import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { gunzipSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import { createTmaServer } from '../src/miniapp/tma-server.mjs';

const get = (port, path, headers = {}) => new Promise((done, fail) => http.get({ port, host: '127.0.0.1', path, headers }, res => {
  const parts = []; res.on('data', c => parts.push(c)); res.on('end', () => done({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) }));
}).on('error', fail));

test('the page is compressed and revalidated: a second opening downloads nothing that has not changed', async t => {
  const server = createTmaServer({ webDir: 'src/miniapp/web', api: {}, botToken: 'x', ownerId: 1 });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address(), source = readFileSync('src/miniapp/web/app.js');
  const plain = await get(port, '/app.js');
  assert.deepEqual(plain.body, source);
  assert.match(plain.headers['cache-control'], /no-cache/, 'a new version is seen at once');
  assert.match(plain.headers['content-security-policy'], /frame-ancestors/);
  const small = await get(port, '/app.js', { 'accept-encoding': 'gzip' });
  assert.equal(small.headers['content-encoding'], 'gzip');
  assert.ok(small.body.length < source.length / 2);
  assert.deepEqual(gunzipSync(small.body), source);
  const again = await get(port, '/app.js', { 'if-none-match': plain.headers.etag });
  assert.equal(again.status, 304);
  assert.equal(again.body.length, 0);
  assert.equal((await get(port, '/app.js', { 'if-none-match': '"old"' })).status, 200);
});
