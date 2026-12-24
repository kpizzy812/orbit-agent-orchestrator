import test from 'node:test';
import assert from 'node:assert/strict';
import { createAutoTitler, fallbackTitle, cleanTitle, drift, titlePrompt, claudeTitleRunner, TITLE_MODEL } from '../src/miniapp/auto-title.mjs';

const flush = () => new Promise(r => setImmediate(r));
function rig(over = {}) {
  const titles = {}, prompts = [];
  let clock = 1_000_000;
  const run = over.run || (async () => over.reply ?? '"Deploy the voice update."');
  const store = {};
  const titler = createAutoTitler({ store, run: async p => { prompts.push(p); return run(p); }, apply: (id, t) => { titles[id] = t; }, now: () => clock, ...over.opts });
  return { titler, titles, prompts, store, tick: ms => { clock += ms; } };
}

test('the first message gets a truncated fallback at once and a model title after it', async () => {
  const r = rig();
  r.titler.note('c1', 'Please deploy the voice update to production and check the logs afterwards, thanks');
  assert.ok(r.titles.c1.endsWith('…') && r.titles.c1.length <= 41, r.titles.c1);
  await flush();
  assert.equal(r.titles.c1, 'Deploy the voice update');
  assert.equal(r.prompts.length, 1);
  assert.match(r.prompts[0], /3 to 6 words, in the language of the messages/);
});

test('not on every message: the third and later messages cost no calls', async () => {
  const r = rig();
  r.titler.note('c1', 'First message about the deploy'); await flush();
  r.titler.note('c1', 'Second one, still the deploy'); await flush();
  assert.equal(r.prompts.length, 2); // first and second only
  for (let i = 0; i < 5; i++) { r.titler.note('c1', 'Another deploy question number ' + i); await flush(); }
  assert.equal(r.prompts.length, 2);
});

test('a clear topic change after enough messages and time renames; a small change does not', async () => {
  const r = rig({ opts: { minGap: 60_000 } });
  r.titler.note('c1', 'Deploy the voice update to production'); await flush();
  r.titler.note('c1', 'Check the deploy logs for the voice update'); await flush();
  r.titler.note('c1', 'And the voice update again please'); // third
  r.titler.note('c1', 'voice update deploy logs production check'); // fourth: same topic, too early anyway
  r.tick(120_000);
  r.titler.note('c1', 'Deploy the voice logs update production check again'); await flush();
  assert.equal(r.prompts.length, 2, 'same topic: no new call');
  r.tick(120_000);
  r.titler.note('c1', 'Now write the quarterly marketing report with blogger budget numbers'); await flush();
  assert.equal(r.prompts.length, 3);
  assert.ok(drift('deploy voice logs', 'quarterly marketing report budget numbers') > .9);
  assert.equal(drift('a b', 'tiny'), 0);
});

test('identical input comes from the cache and the model is not called again', async () => {
  const r = rig();
  r.titler.note('a', 'Deploy the voice update'); await flush();
  r.titler.note('b', 'Deploy the voice update'); await flush();
  assert.equal(r.prompts.length, 1);
  assert.equal(r.titles.b, 'Deploy the voice update');
  assert.ok(Object.keys(r.store.cache).length === 1);
});

test('a failing or empty model keeps the fallback, and the second message tries again', async () => {
  let fail = true;
  const r = rig({ run: async () => { if (fail) throw Error('quota'); return 'Voice fix'; } });
  r.titler.note('c', 'Fix the microphone bug in voice mode'); await flush();
  assert.equal(r.titles.c, 'Fix the microphone bug in voice mode');
  fail = false;
  r.titler.note('c', 'It still loses the last word'); await flush();
  assert.equal(r.titles.c, 'Voice fix');
});

test('titles are cleaned: one short line, no quotes, at most six words', () => {
  assert.equal(cleanTitle('"Title: Fix the very long running microphone problem now."\nextra'), 'Fix the very long running microphone');
  assert.equal(cleanTitle('  \n  '), '');
  assert.equal(cleanTitle('x'.repeat(100)).length, 48);
  assert.equal(fallbackTitle('↪ short'), 'short');
  assert.equal(fallbackTitle('word '.repeat(30)).endsWith('…'), true);
  assert.match(titlePrompt(['a', 'b']), /1\. a\n2\. b/);
});

test('the runner calls the small model without tools and returns its text', async () => {
  const calls = [];
  const launch = (bin, args, opt) => {
    calls.push({ bin, args, opt });
    const handlers = {};
    return { stdout: { on: (e, f) => f('Short title') }, once: (e, f) => { handlers[e] = f; if (e === 'close') queueMicrotask(() => f(0)); }, kill() {} };
  };
  const run = claudeTitleRunner({ bin: 'claude', env: { HOME: '/h' }, launch });
  assert.equal((await run('prompt')).trim(), 'Short title');
  assert.ok(calls[0].args.includes(TITLE_MODEL) && calls[0].args.includes('--tools'));
  assert.equal(calls[0].opt.env.HOME, '/h');
});

test('the same message recorded twice counts once', async () => {
  const r = rig();
  r.titler.note('c', 'Fix the microphone bug in voice mode', 'm1');
  r.titler.note('c', 'Fix the microphone bug in voice mode', 'm1'); await flush();
  assert.equal(r.store.convs.c.n, 1);
  assert.equal(r.prompts.length, 1);
});

test('an old chat keeps its title; only a clear topic change renames it', async () => {
  const r = rig({ opts: { minGap: 1000 } });
  r.titler.note('old', 'Deploy the voice update to production', 'a', false); await flush();
  assert.deepEqual([r.titles.old, r.prompts.length], [undefined, 0]);
  r.tick(5000);
  r.titler.note('old', 'Write the quarterly marketing report with blogger budget numbers', 'b', false); await flush();
  assert.equal(r.prompts.length, 1);
});
