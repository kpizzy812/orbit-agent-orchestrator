import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { createTmaServer } from '../src/miniapp/tma-server.mjs';
import { createVoiceStream } from '../src/voice/voice-stream.mjs';

const botToken = 'test-only';
const event = { target: 'cli', turn: '1', text: 'Hello', done: false };

function auth(id) {
  const params = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id }) });
  const key = createHmac('sha256', 'WebAppData').update(botToken).digest();
  const check = [...params].map(([k, v]) => `${k}=${v}`).join('\n');
  params.set('hash', createHmac('sha256', key).update(check).digest('hex'));
  return { Authorization: `tma ${params}` };
}

test('only an authenticated owner can fetch the live SSE stream', { timeout: 5000 }, async (t) => {
  const api = {};
  const server = createTmaServer({ botToken, ownerId: 1, webDir: '.', api });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const url = `http://127.0.0.1:${server.address().port}/api/orchestra/stream`;
  assert.equal((await fetch(url, { headers: auth(1) })).status, 503);
  api.voiceStream = createVoiceStream();
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await fetch(url, { headers: auth(2) })).status, 401);
  assert.equal((await fetch(url, { method: 'POST', headers: auth(1) })).status, 404);
  api.voiceStream.publish(event);
  const res = await fetch(url, { headers: auth(1) });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^text\/event-stream/);
  assert.match(res.headers.get('cache-control'), /no-store/);
  assert.equal(res.headers.get('x-accel-buffering'), 'no');
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  async function next() {
    while (!buffer.includes('\n\n')) {
      const { value, done } = await reader.read();
      assert.equal(done, false);
      buffer += value;
    }
    const end = buffer.indexOf('\n\n');
    const frame = buffer.slice(0, end);
    buffer = buffer.slice(end + 2);
    return frame;
  }
  assert.match(await next(), /^:/);
  const partial = { ...event, text: 'New\n\ndata: text' };
  const final = { ...partial, text: partial.text + '!', done: true };
  for (const snapshot of [partial, final, { ...event, turn: '2' }]) {
    api.voiceStream.publish({ ...snapshot, extra: 'ignored' });
    const frame = await next();
    assert.match(frame, /^data: /);
    assert.deepEqual(JSON.parse(frame.slice(6)), snapshot);
  }
  await reader.cancel();
});

function connect(stream) {
  const req = new EventEmitter();
  const res = Object.assign(new EventEmitter(), {
    req, frames: [], writableLength: 0,
    writeHead(status) { this.status = status; return this; },
    write(frame) { this.frames.push(frame); },
    end() { this.writableEnded = true; },
    destroy() { this.destroyed = true; },
  });
  stream.subscribe(req, res);
  return res;
}

test('heartbeat, subscriber cap and cleanup on close, abort and error', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const stream = createVoiceStream();
  const clients = Array.from({ length: 8 }, () => connect(stream));
  assert.equal(connect(stream).status, 429);
  clients[0].emit('close');
  clients[1].req.emit('aborted');
  clients[2].emit('error', new Error('disconnected'));
  const replacement = connect(stream);
  assert.equal(replacement.status, 200);
  t.mock.timers.tick(15000);
  stream.publish(event);
  for (const res of clients.slice(0, 3)) assert.equal(res.frames.length, 1);
  for (const res of [...clients.slice(3), replacement]) {
    assert.match(res.frames[1], /^: heartbeat/);
    assert.match(res.frames[2], /^data: /);
    res.emit('close');
  }
});

test('bounds snapshots and drops blocked clients without interrupting others', () => {
  const stream = createVoiceStream();
  const slow = connect(stream);
  const live = connect(stream);
  slow.writableLength = 512 * 1024;
  stream.publish({ ...event, done: 'false' });
  stream.publish({ ...event, target: 'x'.repeat(513) });
  const prefix = 'x'.repeat(65535);
  stream.publish({ ...event, text: prefix + '\u{1D11E}', done: true });
  assert.equal(slow.destroyed, true);
  assert.equal(live.frames.length, 2);
  assert.deepEqual(JSON.parse(live.frames[1].slice(6)), { ...event, text: prefix, done: true });
  live.emit('close');
});
