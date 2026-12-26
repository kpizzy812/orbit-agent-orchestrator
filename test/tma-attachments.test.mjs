import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHmac } from 'node:crypto';
import { createAttachments, attachmentTask, safeName } from '../src/miniapp/attachments.mjs';
import { createTmaServer } from '../src/miniapp/tma-server.mjs';

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(20, 1)]);
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(20, 2)]);
const rig = (options = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tma-att-'));
  let clock = 1_000;
  const a = createAttachments({ dir, now: () => clock, ...options });
  return { a, dir, tick: ms => { clock += ms; }, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
};

test('files are stored like the bot stores Telegram files: private mode, sanitized name, inside the folder', t => {
  const r = rig(); t.after(r.cleanup);
  const saved = r.a.save({ name: '../../etc/pass wd?.txt', data: Buffer.from('hello') });
  assert.equal(saved.kind, 'file');
  assert.equal(saved.name, 'pass_wd_.txt');
  const [file] = r.a.take([saved.id]);
  assert.equal(path.dirname(file.path), r.dir);
  assert.equal(fs.statSync(file.path).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(file.path, 'utf8'), 'hello');
  assert.equal(safeName('.hidden'), 'hidden');
});

test('the kind comes from the content, not from the claimed name or type', t => {
  const r = rig(); t.after(r.cleanup);
  assert.equal(r.a.save({ name: 'shot.txt', data: PNG }).kind, 'image');
  const fake = r.a.save({ name: 'photo.png', data: Buffer.from('<html>not an image</html>') });
  assert.equal(fake.kind, 'file');
  const jpg = r.a.save({ name: 'camera', data: JPG });
  assert.match(r.a.take([jpg.id])[0].path, /\.jpg$/);
});

test('limits: empty, too large, too many waiting and too many per message are clear errors', t => {
  const r = rig({ maxFile: 100 }); t.after(r.cleanup);
  assert.throws(() => r.a.save({ name: 'a', data: Buffer.alloc(0) }), { status: 400 });
  assert.throws(() => r.a.save({ name: 'a', data: Buffer.alloc(101) }), e => e.status === 413 && /too large|limit/i.test(e.message));
  assert.throws(() => r.a.take(Array.from({ length: 11 }, (_, i) => String(i))), { status: 400 });
  for (let i = 0; i < 40; i++) r.a.save({ name: `f${i}`, data: Buffer.from('x') });
  assert.throws(() => r.a.save({ name: 'one more', data: Buffer.from('x') }), { status: 429 });
});

test('an id works once, expires, and an unknown id is refused rather than skipped', t => {
  const r = rig(); t.after(r.cleanup);
  const { id } = r.a.save({ name: 'a.txt', data: Buffer.from('x') });
  const old = r.a.save({ name: 'old.txt', data: Buffer.from('x') });
  assert.equal(r.a.take([id]).length, 1);
  assert.throws(() => r.a.take([id]), { status: 409 }); // used
  assert.throws(() => r.a.take(['nope']), { status: 409 });
  r.tick(61 * 60 * 1000);
  assert.throws(() => r.a.take([old.id]), { status: 409 });
  assert.equal(r.a.size, 0);
  assert.deepEqual(fs.readdirSync(r.dir).filter(f => f.includes('old')), []); // the expired file is removed from disk
});

test('a message with a bad id consumes none of the other attachments', t => {
  const r = rig(); t.after(r.cleanup);
  const good = r.a.save({ name: 'a.txt', data: Buffer.from('x') });
  assert.throws(() => r.a.take([good.id, 'bad']), { status: 409 });
  assert.equal(r.a.take([good.id]).length, 1);
});

test('discard removes files from the disk', t => {
  const r = rig(); t.after(r.cleanup);
  const { id } = r.a.save({ name: 'a.txt', data: Buffer.from('x') });
  r.a.discard([id, 'unknown']);
  assert.deepEqual(fs.readdirSync(r.dir), []);
});

test('the agent gets the path in the same words as for Telegram photos and files', () => {
  const img = { path: '/tmp/i.png', name: 'i.png', image: true }, doc = { path: '/tmp/d.pdf', name: 'd.pdf', image: false };
  const one = attachmentTask([img], 'what is this?');
  assert.match(one.prompt, /image \(\/tmp\/i\.png\) with the request:\nwhat is this\?/);
  assert.equal(one.imagePath, '/tmp/i.png');
  assert.equal(one.displayTitle, '🖼 what is this?');
  const file = attachmentTask([doc], '');
  assert.match(file.prompt, /file \(\/tmp\/d\.pdf\)/);
  assert.equal(file.imagePath, undefined);
  assert.equal(file.displayTitle, '📎 d.pdf');
  const mixed = attachmentTask([img, doc], 'compare');
  assert.match(mixed.prompt, /2 files \(1: \/tmp\/i\.png, 2: \/tmp\/d\.pdf\)/);
  assert.equal(mixed.imagePath, '/tmp/i.png');
  assert.deepEqual(attachmentTask([img, { ...img, path: '/tmp/j.png' }]).imagePath, ['/tmp/i.png', '/tmp/j.png']);
});

function sign(user, token) {
  const p = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify(user), query_id: 'q' });
  const check = [...p.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('\n');
  p.set('hash', createHmac('sha256', createHmac('sha256', 'WebAppData').update(token).digest()).update(check).digest('hex'));
  return p.toString();
}

test('the upload route checks initData, takes the raw file and passes the decoded name; send carries the ids', async t => {
  const calls = [];
  const api = {
    attach: async f => { calls.push(['attach', f.name, f.data.length]); return { id: 'abc', name: f.name, size: f.data.length, kind: 'file' }; },
    discardAttachments: async ids => { calls.push(['discard', ids]); return { ok: true }; },
    send: async (text, target, attachments) => { calls.push(['send', text, attachments]); return { ok: true, queued: true }; },
  };
  const server = createTmaServer({ botToken: 'tok', ownerId: 7, webDir: 'src/miniapp/web', api });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const owner = `tma ${sign({ id: 7 }, 'tok')}`, stranger = `tma ${sign({ id: 8 }, 'tok')}`;
  const up = (auth, body = Buffer.from('data')) => fetch(`${base}/api/attach`, { method: 'POST', body, headers: { authorization: auth, 'x-file-name': encodeURIComponent('\u043e\u0442\u0447\u0451\u0442.pdf'), 'content-type': 'application/octet-stream' } });
  assert.equal((await up(stranger)).status, 401);
  assert.equal((await up('')).status, 401);
  assert.deepEqual(calls, []);
  const ok = await up(owner);
  assert.equal(ok.status, 200);
  assert.deepEqual(calls[0], ['attach', '\u043e\u0442\u0447\u0451\u0442.pdf', 4]);
  const send = await fetch(`${base}/api/send`, { method: 'POST', headers: { authorization: owner, 'content-type': 'application/json' }, body: JSON.stringify({ text: '', attachments: ['abc'] }) });
  assert.equal(send.status, 200); // an attachment alone is a message
  assert.deepEqual(calls.at(-1), ['send', '', ['abc']]);
  const empty = await fetch(`${base}/api/send`, { method: 'POST', headers: { authorization: owner, 'content-type': 'application/json' }, body: JSON.stringify({ text: ' ' }) });
  assert.equal(empty.status, 400);
  // there is no route that returns an uploaded file
  for (const p of ['/api/attach/abc', '/tmp/x', '/api/file?id=abc']) assert.notEqual((await fetch(`${base}${p}`, { headers: { authorization: owner } })).status, 200);
});

test('an oversized upload is refused by its declared length before it is read', async t => {
  const server = createTmaServer({ botToken: 'tok', ownerId: 7, webDir: 'src/miniapp/web', api: { attach: async () => assert.fail('must not be called') } });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const res = await fetch(`http://127.0.0.1:${server.address().port}/api/attach`, { method: 'POST', body: Buffer.alloc(21 * 1024 * 1024), headers: { authorization: `tma ${sign({ id: 7 }, 'tok')}` } }).catch(e => e);
  assert.ok(res instanceof Error || res.status === 413, String(res.status));
});

test('browser calls can use only their own uploads, once, for the orchestrator', async t => {
  const r = rig(); t.after(r.cleanup);
  let generation = 'first';
  const server = createTmaServer({ botToken:'tok', ownerId:7, webDir:'src/miniapp/web', api:{
    voiceGeneration: () => generation, attach:r.a.save,
    discardAttachments(ids, scope) { r.a.discard(ids, scope); return { ok:true }; },
    talk(body, claim, scope) { return { name:r.a.take(body.attachments, scope)[0].name }; },
  }});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const post = (authorization, route, body = {}) => fetch(`http://127.0.0.1:${server.address().port}/api/${route}`, {
    method:'POST', headers:{authorization, 'x-file-name':'notes.txt'}, body:JSON.stringify(body),
  });
  const owner = `tma ${sign({id:7}, 'tok')}`;
  const {ticket} = await (await post(owner, 'orchestra/ticket')).json();
  const auth = `Voice ${(await (await post(`Ticket ${ticket}`, 'orchestra/exchange')).json()).token}`;
  const {id} = await (await post(auth, 'attach')).json();
  const chat = await (await post(owner, 'attach')).json();
  const talk = (token, file, target = 'orchestrator') => post(token, 'orchestra', {targets:[target], text:'read', attachments:[file]});
  assert.equal((await talk(auth, id, 'worker')).status, 401);
  assert.equal((await talk(auth, chat.id)).status, 409);
  assert.equal((await talk(owner, id)).status, 409);
  await post(auth, 'attach/discard', {ids:[chat.id]});
  assert.equal(r.a.take([chat.id]).length, 1);
  assert.equal((await (await talk(auth, id)).json()).name, 'notes.txt');
  assert.equal((await talk(auth, id)).status, 409);
  generation = 'second';
  assert.equal((await post(auth, 'attach')).status, 401);
});
