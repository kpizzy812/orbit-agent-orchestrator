import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStateStore } from '../src/bot/state-store.mjs';

const tmpFile = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'state-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'state.json');
};

test('save() returns fast and coalesces a burst into few writes', async (t) => {
  const file = tmpFile(t);
  const state = { n: 0, pad: 'x'.repeat(400_000) };
  const store = createStateStore(file, () => state, { delayMs: 20 });
  const t0 = performance.now();
  for (let i = 0; i < 200; i++) { state.n = i; store.save(); }
  const callerMs = performance.now() - t0;
  assert.ok(callerMs < 50, `200 save() calls took ${callerMs}ms on the caller`);
  await store.flush();
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).n, 199);
  assert.ok(store.writes <= 3, `expected coalesced writes, got ${store.writes}`);
  assert.equal(store.pending, false);
});

test('writes made during an in-flight write are not lost', async (t) => {
  const file = tmpFile(t);
  const state = { n: 0 };
  const store = createStateStore(file, () => state, { delayMs: 1 });
  state.n = 1; store.save();
  await new Promise((r) => setTimeout(r, 3));
  state.n = 2; store.save();
  await store.flush();
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).n, 2);
});

test('flushSync persists pending state immediately with 0600 mode and no tmp left', (t) => {
  const file = tmpFile(t);
  const state = { a: 1 };
  const store = createStateStore(file, () => state, { delayMs: 10_000 });
  store.save();
  assert.equal(fs.existsSync(file), false);
  store.flushSync();
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).a, 1);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.existsSync(`${file}.tmp`), false);
  assert.equal(store.pending, false);
});

test('a failed write keeps state dirty and is retried by flush', async (t) => {
  const file = tmpFile(t);
  const state = { a: 1 };
  let fail = true;
  const fsApi = { ...fs, promises: { ...fs.promises, writeFile: async (...a) => { if (fail) { fail = false; throw new Error('boom'); } return fs.promises.writeFile(...a); } } };
  const errors = [];
  const store = createStateStore(file, () => state, { delayMs: 1, fsApi, onError: (...a) => errors.push(a.join(' ')) });
  store.save();
  await store.flush();
  assert.equal(errors.length, 1);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).a, 1);
});

test('a 500-update burst on a real-sized state blocks the loop far less than sync writes', async (t) => {
  const file = tmpFile(t);
  const state = { items: Array.from({ length: 4000 }, (_, i) => ({ i, text: 'y'.repeat(60) })) };
  const syncStart = performance.now();
  for (let i = 0; i < 100; i++) { fs.writeFileSync(`${file}.s`, JSON.stringify(state, null, 2)); fs.renameSync(`${file}.s`, `${file}.sync`); }
  const syncMs = performance.now() - syncStart;
  const store = createStateStore(file, () => state, { delayMs: 20 });
  const start = performance.now();
  for (let i = 0; i < 100; i++) store.save();
  const asyncMs = performance.now() - start;
  await store.flush();
  assert.ok(asyncMs * 20 < syncMs, `async caller cost ${asyncMs}ms vs sync ${syncMs}ms`);
});

// A restart calls flushSync() and exits at once, so a write still in flight never lands.
test('flushSync during an in-flight write persists the newest state and is not overwritten by it', async (t) => {
  const file = tmpFile(t);
  const state = { n: 1 };
  let started, release;
  const writing = new Promise((r) => { started = r; });
  const gate = new Promise((r) => { release = r; });
  const fsApi = { ...fs, promises: { ...fs.promises, writeFile: async (...a) => { await fs.promises.writeFile(...a); started(); await gate; } } };
  const store = createStateStore(file, () => state, { delayMs: 1, fsApi });
  store.save();
  const keepAlive = setTimeout(() => {}, 30_000); // the store's own timer is unref'ed
  await writing;
  state.n = 2; store.save(); store.flushSync();
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).n, 2);
  state.n = 3; // not saved: only the stale in-flight snapshot is left to land
  release();
  await store.flush();
  clearTimeout(keepAlive);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).n, 2);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['state.json']);
});

test('flushSync writes what an in-flight write has not landed yet, even with nothing newly dirty', async (t) => {
  const file = tmpFile(t);
  const state = { n: 1 };
  let started;
  const writing = new Promise((r) => { started = r; });
  const fsApi = { ...fs, promises: { ...fs.promises, writeFile: () => { started(); return new Promise(() => {}); } } };
  const store = createStateStore(file, () => state, { delayMs: 1, fsApi });
  store.save();
  const keepAlive = setTimeout(() => {}, 30_000);
  await writing;
  store.flushSync();
  clearTimeout(keepAlive);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).n, 1);
});
