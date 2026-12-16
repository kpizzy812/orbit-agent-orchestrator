import test from 'node:test';
import assert from 'node:assert/strict';
import { t } from '../src/miniapp/web/i18n.js';
import { createTray, renderTray, formatSize, fileName, MAX_FILE } from '../src/miniapp/web/attach.js';

const file = (name, size = 10, type = 'text/plain') => ({ name, size, type });
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const flush = () => new Promise(r => setImmediate(r));

function rig(options = {}) {
  const uploads = [], discarded = [], errors = [], changes = [];
  const tray = createTray({
    upload: (f, o) => { const d = deferred(); uploads.push({ f, o, d }); return d.promise; },
    t, discard: ids => discarded.push(...ids), error: m => errors.push(m), change: () => changes.push(tray.items.length), ...options,
  });
  return { tray, uploads, discarded, errors, changes };
}

test('files are uploaded with progress and become ready with a server id', async () => {
  const { tray, uploads } = rig();
  assert.equal(tray.add([file('a.txt'), file('b.pdf')]), 2);
  assert.equal(tray.busy, true);
  uploads[0].o.progress(.5);
  assert.equal(tray.items[0].progress, .5);
  uploads[0].d.resolve({ id: 'id-a' }); uploads[1].d.resolve({ id: 'id-b' });
  await flush();
  assert.equal(tray.busy, false);
  assert.deepEqual(tray.ids(), ['id-a', 'id-b']);
});

test('limits are explained: empty, too large and too many files', () => {
  const { tray, errors } = rig();
  assert.equal(tray.add([file('e', 0), file('big', MAX_FILE + 1)]), 0);
  assert.match(errors[0], /empty/); assert.match(errors[1], /too large.*20 MB/);
  const many = Array.from({ length: 12 }, (_, i) => file(`f${i}`));
  assert.equal(tray.add(many), 10);
  assert.match(errors.at(-1), /up to 10/);
});

test('removing a file mid-upload aborts it and discards the id if it arrives anyway; removing a ready one discards it', async () => {
  const { tray, uploads, discarded } = rig();
  tray.add([file('a'), file('b')]);
  const [first, second] = tray.items.map(i => i.key);
  tray.remove(first);
  assert.equal(uploads[0].o.signal.aborted, true);
  uploads[0].d.resolve({ id: 'late' }); await flush();
  assert.deepEqual(discarded, ['late']);
  uploads[1].d.resolve({ id: 'ready' }); await flush();
  tray.remove(second);
  assert.deepEqual(discarded, ['late', 'ready']);
  assert.equal(tray.items.length, 0);
});

test('a failed upload shows its reason, blocks nothing silently and can be retried', async () => {
  const { tray, uploads, errors } = rig();
  tray.add([file('a')]);
  uploads[0].d.reject(new Error('Error 500')); await flush();
  assert.equal(tray.failed, true);
  assert.match(errors[0], /a: Error 500/);
  assert.deepEqual(tray.ids(), []);
  tray.retry(tray.items[0].key);
  assert.equal(tray.busy, true);
  uploads[1].d.resolve({ id: 'ok' }); await flush();
  assert.deepEqual(tray.ids(), ['ok']);
});

test('clear forgets the files without discarding them: the server owns them after a send', async () => {
  const { tray, uploads, discarded } = rig();
  tray.add([file('a')]); uploads[0].d.resolve({ id: 'x' }); await flush();
  tray.clear();
  assert.deepEqual([tray.items.length, discarded], [0, []]);
});

test('images get a preview that is released on removal; pasted screenshots get a real name', () => {
  const released = [];
  const { tray } = rig({ preview: f => `blob:${f.name}`, release: u => released.push(u) });
  tray.add([file('image.png', 10, 'image/png')]);
  assert.match(tray.items[0].name, /^image-\w+1\.png$/);
  assert.equal(tray.items[0].url, 'blob:image.png');
  tray.remove(tray.items[0].key);
  assert.deepEqual(released, ['blob:image.png']);
  assert.equal(fileName(file('report.pdf')), 'report.pdf');
  assert.equal(formatSize(512), '512 B'); assert.equal(formatSize(2048), '2 KB'); assert.equal(formatSize(3 * 1_048_576), '3.0 MB');
});

test('chips are drawn per file with progress, size, error and a remove button', async () => {
  const el = () => ({ children: [], className: '', dataset: {}, style: {}, attrs: {}, append(...c) { this.children.push(...c); }, replaceChildren(...c) { this.children = c; }, setAttribute(k, v) { this.attrs[k] = v; } });
  const doc = { createElement: el };
  const root = el();
  const { tray, uploads } = rig();
  tray.add([file('a.txt', 2048), file('b.txt')]);
  uploads[1].d.reject(new Error('nope')); await flush();
  uploads[0].d.resolve({ id: 'a' }); await flush();
  renderTray(root, tray, { doc });
  assert.equal(root.children.length, 2);
  assert.match(root.children[0].className, /ready/); assert.match(root.children[1].className, /error/);
  const text = c => JSON.stringify(c.children.map(x => x.textContent ?? x.children?.map(y => y.textContent)));
  assert.match(text(root.children[0]), /a\.txt.*2 KB/);
  assert.match(text(root.children[1]), /nope/);
  root.children[0].children.at(-1).onclick();
  assert.equal(tray.items.length, 1);
  assert.equal(root.hidden, false);
});
