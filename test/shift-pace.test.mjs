import test from 'node:test';
import assert from 'node:assert/strict';
import { nextSeat, windowRoom } from '../src/orchestra/shift-pace.mjs';
import { memory, minFreeMemory, serverHold, treeCpu } from '../src/orchestra/server-health.mjs';
import { nextTime } from '../src/orchestra/night.mjs';

const HOUR = 3_600_000, now = Date.UTC(2026, 0, 10, 0, 0), limits = { floor: 4, max: 8 };
const usage = (five, fiveLeft, week, weekLeft, at = now) => ({ at, fiveHour: { used: five, resetsAt: now + fiveLeft * HOUR, at }, week: { used: week, resetsAt: now + weekLeft * HOUR, at } });
const row = (id, u, extra = {}) => ({ id, reserve: false, usage: u, limitedUntil: 0, running: 0, ...extra });
const seat = (rows, extra = {}) => nextSeat(rows, { now, floor: 4, max: 8, working: rows.reduce((n, r) => n + r.running, 0), ...extra });

test('a window close to its ceiling lets sessions run out one after another, not all at once', () => {
  const slots = [0.5, 0.81, 0.84, 0.87, 0.89, 0.9].map(used => windowRoom('fiveHour', usage(used, 2, 0.1, 80), now, limits).slots);
  assert.deepEqual(slots, [4, 4, 3, 2, 1, 0]);
  assert.equal(windowRoom('week', usage(0.1, 2, 0.97, 80), now, limits).slots, 0);
});
test('above the floor only when the window would reset unspent, and never two starts in a row', () => {
  assert.deepEqual(seat([row('a', usage(0.3, 1, 0.2, 80), { running: 4 })]), { account: 'a', reserve: false });
  assert.equal(seat([row('a', usage(0.3, 1, 0.2, 80), { running: 4 })], { lastStartAt: now - 60_000 }).wait, 'gap');
  assert.equal(seat([row('a', usage(0.3, 4.5, 0.2, 80), { running: 4 })]).wait, 'pace');
  assert.equal(seat([row('a', usage(0.3, 1, 0.94, 80), { running: 4 })]).wait, 'pace', 'a week that is nearly spent is not hurried');
});
test('no reading, an old one or a passed reset: the floor is allowed and corrected by the next reading', () => {
  for (const u of [null, usage(0.95, 2, 0.1, 80, now - 2 * HOUR), usage(0.95, -0.1, 0.1, 80)]) assert.equal(seat([row('a', u, { running: 3 })]).account, 'a');
});
test('the reserve comes last, fills the gap to the floor and no more', () => {
  const spare = running => row('spare', usage(0.1, 1, 0.1, 80), { reserve: true, running });
  assert.equal(seat([row('a', usage(0.2, 4, 0.1, 80), { running: 1 }), spare(0)]).account, 'a');
  assert.deepEqual(seat([row('a', usage(0.95, 1, 0.1, 80)), spare(1)]), { account: 'spare', reserve: true });
  assert.equal(seat([row('a', usage(0.95, 1, 0.1, 80)), spare(4)]).wait, 'floor');
  assert.deepEqual(seat([row('a', usage(0.95, 1, 0.1, 80))]), { wait: 'limits', until: now + HOUR });
});
test('server room: memory, disk and the queue of heavy tasks', () => {
  const GB = 1024 ** 3;
  assert.deepEqual(memory(() => 'MemTotal:       65536 kB\nMemFree:  1 kB\nMemAvailable:   1024 kB\n'), { free: 1024 * 1024, total: 65536 * 1024 });
  assert.equal(minFreeMemory(64 * GB, {}), 6.4 * GB);
  assert.equal(minFreeMemory(8 * GB, {}), 2 * GB);
  const mem = { free: 3 * GB, total: 64 * GB };
  assert.equal(serverHold({ mem, env: {} }).reason, 'memory');
  assert.equal(serverHold({ mem, env: { ORBIT_SHIFT_MIN_FREE_MEM_GB: '1' } }), null);
  assert.equal(serverHold({ mem, env: { ORBIT_SHIFT_MIN_FREE_MEM_GB: '1' }, disk: 'low' }).reason, 'disk');
  assert.equal(serverHold({ mem, env: { ORBIT_SHIFT_MIN_FREE_MEM_GB: '1' }, heavyFull: true }).reason, 'heavy');
});
test('CPU of a process tree counts descendants and reaped children', () => {
  const stat = { 10: '10 (a b) x) S 1 0 0 0 0 0 0 0 0 0 5 1 2 0 0', 11: '11 (c) S 10 0 0 0 0 0 0 0 0 0 7 0 0 0 0', 12: '12 (d) S 1 0 0 0 0 0 0 0 0 0 99 0 0 0 0' };
  assert.equal(treeCpu(10, { list: () => Object.keys(stat), read: pid => stat[pid] }), 15);
  assert.equal(treeCpu(13, { list: () => Object.keys(stat), read: pid => stat[pid] }), null);
});
test('the next HH:MM on the clock of the owner, also over a clock change', () => {
  assert.equal(new Date(nextTime('08:00', 'UTC', now)).toISOString(), '2026-01-10T08:00:00.000Z');
  assert.equal(new Date(nextTime('00:00', 'UTC', now)).toISOString(), '2026-01-11T00:00:00.000Z');
  assert.equal(new Date(nextTime('08:00', 'Europe/Berlin', Date.UTC(2026, 2, 28, 22, 0))).toISOString(), '2026-03-29T06:00:00.000Z');
});
