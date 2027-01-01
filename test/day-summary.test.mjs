import test from 'node:test';
import assert from 'node:assert/strict';
process.env.ORBIT_LANG = 'en';
delete process.env.QUOTA_DISPLAY_TZ; delete process.env.OWNER_TZ;
const { createDaySummary, sentenceOf, summaryText } = await import('../src/orchestra/day-summary.mjs');
const HOUR = 3_600_000, NINE = Date.UTC(2027, 0, 1, 18, 0); // 21:00 UTC+3

function setup(over = {}) {
  const h = { s: {}, at: NINE - 5 * HOUR, sent: [], open: [], up: true, shift: false };
  h.day = createDaySummary({ s: h.s, now: () => h.at, save() {}, waiting: () => h.open, quiet: () => h.shift, send: async d => { if (!h.up) return false; h.sent.push(d.day); return true; }, ...over });
  h.add = (id, report, ok = true, more = {}) => h.day.add({ id, key: id, project: 'app', report, ok, ...more });
  return h;
}

test('the summary goes out once at 21:00 in the default zone, without what was already told', async () => {
  const h = setup();
  h.add('a', 'The new map loads twice as fast. Details follow.');
  h.add('b', 'The login screen is fixed and checked.');
  h.add('c', 'The nightly build failed on Windows.', false);
  h.day.told('b');
  h.open = [{ id: 'q', project: 'app', text: 'Which of the two covers to keep' }];
  await h.day.tick();
  assert.deepEqual(h.sent, [], 'not before the hour');
  h.at = NINE;
  await h.day.tick(); await h.day.tick();
  assert.deepEqual(h.sent, ['The day in short.\nReady: app: The new map loads twice as fast.\nNot finished or broke: app: The nightly build failed on Windows.\nWaiting for your choice: app: Which of the two covers to keep.']);
  h.at += 24 * HOUR;
  await h.day.tick();
  assert.equal(h.sent.length, 1, 'an old question alone is no news');
});

test('an empty day, a switched off summary and a running shift send nothing; a late start still does', async () => {
  const h = setup();
  h.at = NINE;
  await h.day.tick();
  assert.deepEqual(h.sent, []);
  h.at += 24 * HOUR;
  h.add('a', 'The importer now keeps the order.');
  h.day.command('off'); await h.day.tick();
  h.day.command('on'); h.shift = true; await h.day.tick();
  assert.deepEqual(h.sent, []);
  h.shift = false; h.at += 2 * HOUR; await h.day.tick();
  assert.equal(h.sent.length, 1);
});

test('a failed send is tried three times; another hour can be set; an older digest is not repeated', async () => {
  let covered = 0;
  const h = setup({ since: () => covered });
  assert.match(h.day.command('7:30'), /07:30/);
  assert.match(h.day.command('25:00'), /Expected/);
  h.at = NINE - 14 * HOUR; h.add('a', 'The importer now keeps the order.'); h.add('b', 'The backlog item is complete.', true, { backlog: true }); covered = h.at;
  h.at = Date.UTC(2027, 0, 1, 4, 30); h.up = false;
  for (let i = 0; i < 5; i++) { await h.day.tick(); h.at += 6 * 60_000; }
  assert.equal(h.s.daySummary.tries, 3);
  h.up = true; h.at += 24 * HOUR - 30 * 60_000;
  await h.day.tick();
  assert.equal(h.sent.length, 1);
  assert.doesNotMatch(h.sent[0], /backlog item/);
});

test('a chat title names the work; a report that says it is not finished is not ready', async () => {
  const h = setup({ titleOf: key => ({ a: 'Sound comparison for the game', b: '[Context: the previous' })[key] || '' });
  h.add('a', 'The build is ready.'); h.add('b', 'The importer now keeps the order.'); h.add('c', 'The task is not finished yet.');
  h.at = NINE; await h.day.tick();
  assert.equal(h.sent[0], 'The day in short.\nReady: app: The importer now keeps the order; app: Sound comparison for the game.\nNot finished or broke: app: The task is not finished yet.');
});

test('sentences carry no paths, hashes or file names, and a full day fits in 500 characters', () => {
  assert.equal(sentenceOf('## Result\n**The map is ready.** See `src/map.mjs`.'), 'The map is ready');
  assert.equal(sentenceOf('Changed src/orchestra/feed.mjs and notes.md.\nThe evening feed is quieter now.'), 'The evening feed is quieter now');
  assert.equal(sentenceOf('Commit bf305e6 is on the branch.'), '');
  const many = n => Array.from({ length: n }, (_, i) => ({ project: 'a-long-project-name', text: `${'word '.repeat(16)}${i}` }));
  const text = summaryText({ ready: many(30), broken: many(9), waiting: many(12) });
  assert.ok(text.length <= 500 && /more/.test(text), text);
  assert.equal(summaryText({}), '');
});
