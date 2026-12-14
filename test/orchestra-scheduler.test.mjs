import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createScheduler } from '../src/orchestra/orchestra-scheduler.mjs';

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'scheduler-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let now = 1700000000000;
  t.mock.method(Date, 'now', () => now);
  const sent = [];
  const open = () => createScheduler(dir);
  return { dir, open, s: open(), sent, deliver: async item => sent.push(item),
    advance: minutes => { now += minutes * 60000; } };
}

test('timer survives reopening; repeat skips missed intervals and gets a new deliveryId', async t => {
  const { s, open, advance, sent, deliver } = setup(t);
  const once = s.schedule({ minutes: 1, reason: 'once' });
  const repeat = s.schedule({ minutes: 2, repeatMinutes: 3, reason: 'repeat' });
  assert.deepEqual(open().list(), [once, repeat]);
  await s.tick([], deliver);
  assert.equal(sent.length, 0);
  advance(1);
  await open().tick([], deliver);
  assert.deepEqual(sent.map(x => x.id), [once.id]);
  advance(100);
  await s.tick([], deliver);
  advance(2);
  await s.tick([], deliver);
  assert.equal(sent.length, 2);
  advance(1);
  await s.tick([], deliver);
  assert.deepEqual(sent.map(x => x.reason), ['once', 'repeat', 'repeat']);
  assert.equal(new Set(sent.map(x => x.deliveryId)).size, 3);
  assert.equal(s.cancel(repeat.id), true);
  assert.equal(s.cancel(repeat.id), false);
  assert.deepEqual(open().list(), []);
});

test('observations filter targets, coalesce bursts, respect cooldown and require a fresh event', async t => {
  const { s, open, advance, sent, deliver } = setup(t);
  s.schedule({ event: 'completed', target: 'a', repeatMinutes: 2, reason: 'review' });
  s.schedule({ event: 'failed', reason: 'alert' });
  const done = { event: 'completed', target: 'a', text: 'first' };
  assert.equal(s.observe({ ...done, target: 'b' }), 0);
  assert.equal(s.observe(done), 1);
  assert.equal(s.observe({ ...done, text: 'second' }), 0);
  assert.equal(s.observe({ event: 'failed', target: 'b', text: 'x'.repeat(5000) }), 1);
  await open().tick([], deliver);
  assert.match(sent[0].trigger, /completed.*a.*first/);
  assert.match(sent[1].trigger, /failed.*b/);
  assert.ok(sent[1].trigger.length < 600);
  assert.equal(s.observe(done), 0);
  advance(2);
  await s.tick([], deliver);
  assert.equal(sent.length, 2);
  assert.equal(s.observe(done), 1);
  await s.tick([], deliver);
  assert.notEqual(sent[2].deliveryId, sent[0].deliveryId);
});

test('stalled uses running time, target and inclusive threshold', async t => {
  const { s, advance, sent, deliver } = setup(t);
  s.schedule({ minutes: 5, reason: 'check', event: 'stalled', target: 'a' });
  const running = [{ target: 'b', startedAt: 0 }, { target: 'a', startedAt: Date.now() }];
  advance(4);
  await s.tick(running, deliver);
  assert.equal(sent.length, 0);
  advance(1);
  await s.tick(running, deliver);
  await s.tick(running, deliver);
  assert.equal(sent.length, 1);
  assert.match(sent[0].trigger, /stalled.*a.*5/);
});

test('failed delivery retains exact payload through restart, backs off and does not block others', async t => {
  const { open, s, sent, advance, deliver } = setup(t);
  s.schedule({ minutes: 1, event: 'stalled', reason: 'stuck' });
  s.schedule({ minutes: 1, reason: 'other' });
  const fail = async item => {
    sent.push(item);
    if (item.reason === 'stuck') throw new Error('offline');
  };
  const running = [{ target: 'x', startedAt: Date.now() }];
  advance(1);
  await s.tick(running, fail);
  assert.ok(sent[0].deliveryId);
  assert.equal(open().list()[0].pending.deliveryId, sent[0].deliveryId);
  await open().tick([], fail);
  assert.equal(sent.length, 2);
  advance(1);
  await s.tick([], fail);
  advance(1);
  await s.tick([], deliver);
  assert.equal(sent.length, 3);
  advance(1);
  await open().tick([], deliver);
  assert.deepEqual(sent, [sent[0], sent[1], sent[0], sent[0]]);
  assert.deepEqual(s.list(), []);
});

test('overlapping ticks, cancellation and observation during delivery do not overwrite state', async t => {
  const { s, open, advance, sent, deliver } = setup(t);
  const first = s.schedule({ minutes: 1, repeatMinutes: 2, reason: 'first' });
  const second = s.schedule({ minutes: 1, reason: 'second' });
  advance(1);
  const other = open();
  await s.tick([], async item => {
    sent.push(item);
    await other.tick([], deliver);
    other.cancel(first.id);
    other.cancel(second.id);
    other.schedule({ event: 'failed', reason: 'new' });
    other.observe({ event: 'failed', target: 'x' });
  });
  await s.tick([], deliver);
  assert.deepEqual(sent.map(x => x.reason), ['first', 'new']);
  assert.deepEqual(s.list(), []);
});

test('rolling quota survives restart, retains transient events and isolates owners', async t => {
  const { dir, s, open, advance, sent, deliver } = setup(t);
  const other = createScheduler(join(dir, 'other'));
  for (let i = 0; i < 10; i++) s.schedule({ minutes: 1, reason: 'timer' });
  other.schedule({ minutes: 1, reason: 'independent' });
  advance(1);
  await s.tick([], deliver);
  s.schedule({ minutes: 1, event: 'stalled', reason: 'late' });
  await open().tick([{ target: 'x', startedAt: 0 }], deliver);
  assert.equal(sent.length, 10);
  await other.tick([], deliver);
  assert.equal(sent[10].reason, 'independent');
  advance(1);
  await open().tick([], deliver);
  assert.equal(sent[11].reason, 'late');
});

test('invalid inputs and capacity; corrupt JSON is not silently discarded', t => {
  const { dir, s } = setup(t);
  const valid = { minutes: 1, reason: 'ok' };
  for (const bad of [{ minutes: 0 }, { minutes: Infinity }, { repeatMinutes: -1 }, { event: 'bad' },
    { target: '' }, { reason: '  ' }, { event: 'stalled', minutes: undefined }]) {
    assert.throws(() => s.schedule({ ...valid, ...bad }));
  }
  for (let i = 0; i < 100; i++) s.schedule(valid);
  assert.throws(() => s.schedule(valid), /limit/);
  writeFileSync(join(dir, 'orchestra-scheduler.json'), '{');
  assert.throws(() => s.schedule(valid), SyntaxError);
});
