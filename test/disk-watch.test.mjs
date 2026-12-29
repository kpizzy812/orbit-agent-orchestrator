import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.ORBIT_LANG = 'en';
const { diskWarning, fullWarning, growth, growthLines, hoursLeft, readHistory, sampleDisk } = await import('../src/agents/disk-watch.mjs');

const GB = 1024 ** 3, HOUR = 3600e3;

test('samples are kept for 30 days and name what grew', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-disk-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = path.join(home, 'disk-history.jsonl');
  const at = (now, free, copies) => sampleDisk(file, [['copies/demo', 'a'], ['docker', 'b'], ['gone', 'c']], {
    now, room: () => ({ free: free * GB, total: 400 * GB }), measure: async (dir) => ({ a: copies * GB, b: 80 * GB, c: null })[dir] });
  await at(0, 90, 10);
  await at(31 * 24 * HOUR, 80, 20);
  assert.equal(readHistory(file).length, 1); // the month-old sample expired
  const history = await at(32 * 24 * HOUR, 50, 45);
  assert.equal(readHistory(file).length, 2);
  assert.deepEqual(history.at(-1).parts, { 'copies/demo': 45 * GB, docker: 80 * GB });
  assert.deepEqual(growth(history, 24 * HOUR), { hours: 24, used: 30 * GB, top: { name: 'copies/demo', bytes: 25 * GB } });
  assert.match(growthLines(history)[0], /24 h: \+30 GB, most: copies\/demo \+25 GB/);
});

test('one warning a day ahead, again only after the danger has passed', () => {
  const at = (hour, free) => ({ at: hour * HOUR, free: free * GB, total: 400 * GB, parts: {} });
  assert.equal(hoursLeft([at(0, 100)], 10 * GB), null);
  assert.equal(hoursLeft([at(0, 100), at(1, 60)], 10 * GB), null); // too short to call it a pace
  const fast = [at(0, 60), at(3, 45)]; // 5 GB an hour, 35 GB to spare
  assert.equal(Math.round(hoursLeft(fast, 10 * GB)), 7);
  const memo = {};
  assert.match(diskWarning(fast, 10 * GB, memo), /about 7 h: 45 GB free/);
  memo.warned = true;
  assert.equal(diskWarning(fast, 10 * GB, memo), null);
  assert.equal(diskWarning([at(0, 200), at(3, 199)], 10 * GB, memo), null);
  assert.equal(memo.warned, false);
});

test('fuller than the target: told at 80 %, again at every further 5 %, and anew after it went down', () => {
  const memo = {}, history = [{ at: 1, free: 0, total: 0, parts: { docker: 80 * GB, '/tmp': 5 * GB } }];
  const at = (percent) => {
    const w = fullWarning({ total: 420 * GB, free: 4 * GB * (100 - percent), used: percent / 100 }, history, memo, 0.8);
    if (w) memo.full = w.step;
    return w?.step || 0;
  };
  assert.deepEqual([70, 80, 82, 85, 84, 91, 79, 81, 77, 80].map(at), [0, 1, 0, 2, 0, 3, 0, 0, 0, 1]);
  const text = fullWarning({ total: 420 * GB, free: 36 * GB, used: 0.91 }, history, {}, 0.8).text;
  assert.match(text, /91 % full: 36 GB free.*at most 80 %, that takes 44 GB more/);
  assert.match(text, /docker 80 GB, \/tmp 5\.0 GB/);
  assert.equal(fullWarning({ total: 1, free: 0, used: 1 }, history, {}, 0), null);
});
