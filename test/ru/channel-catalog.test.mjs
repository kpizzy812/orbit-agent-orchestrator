// Every literal t()/data() key of the channel assistant has a Russian entry, and no Cyrillic leaks into its code.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const dir = path.resolve('src/channel');
const files = readdirSync(dir).filter((f) => f.endsWith('.mjs')).map((f) => path.join(dir, f));

test('channel assistant: Russian catalog covers every key, source files stay English', async () => {
  const catalog = (await import(pathToFileURL(path.resolve('src/locales/ru/channel.mjs')).href)).default;
  const missing = [];
  for (const file of files) {
    const src = readFileSync(file, 'utf8');
    assert.equal(/[Ѐ-ӿ]/.test(src), false, `${path.basename(file)} contains Cyrillic`);
    for (const m of src.matchAll(/\bt\(\s*'((?:[^'\\]|\\.)*)'/g)) {
      const key = m[1].replace(/\\'/g, "'").replace(/\\"/g, '"');
      if (!(key in catalog)) missing.push(key);
    }
    for (const m of src.matchAll(/\bdata\(\s*'([\w.]+)'/g)) if (!(m[1] in catalog)) missing.push(m[1]);
  }
  assert.deepEqual(missing, []);
  for (const key of ['channel.ad_words', 'channel.digest_words', 'channel.boost_words', 'channel.folders']) assert.ok(Array.isArray(catalog[key]), key);
});

test('a Russian complaint about clarity is recognised, an ordinary edit is not', async () => {
  process.env.ORBIT_LANG = 'ru';
  const { isUnclearNote } = await import('../../src/channel/brief.mjs');
  // "not clear what this is for" and "make it shorter"
  assert.equal(isUnclearNote('\u043d\u0435 \u043f\u043e\u043d\u044f\u0442\u043d\u043e, \u043a \u0447\u0435\u043c\u0443 \u044d\u0442\u043e'), true);
  assert.equal(isUnclearNote('\u044f \u0432\u043e\u0442 \u0447\u0438\u0442\u0430\u044e \u0435\u0433\u043e \u0438 \u043d\u0435 \u043f\u043e\u043d\u0438\u043c\u0430\u044e'), true);
  assert.equal(isUnclearNote('\u0441\u043e\u043a\u0440\u0430\u0442\u0438'), false);
});

test('a Russian document name is noticed in the text', async () => {
  process.env.ORBIT_LANG = 'ru';
  const { documentNames } = await import('../../src/channel/brief.mjs');
  // "notification 2027-4"
  assert.equal(documentNames('\u0443\u0432\u0435\u0434\u043e\u043c\u043b\u0435\u043d\u0438\u0435 2027-4').length, 1);
});


test('the no-impact guard recognises both post languages regardless of the interface locale', async () => {
  const { noImpactPhrases, guardNoImpact } = await import('../../src/channel/no-impact.mjs');
  const { briefBlock, parseBrief } = await import('../../src/channel/brief.mjs');
  for (const locale of ['en', 'ru']) {
    process.env.ORBIT_LANG = locale;
    for (const phrase of ['Для вас ничего не меняется', 'Вам это ничего не меняет', 'Делать ничего не нужно', 'Вас это не касается', 'Никаких действий не требуется', 'Nothing changes for you', 'You don’t need to do anything']) {
      assert.deepEqual(noImpactPhrases(`${phrase}.`), [phrase]);
    }
    const useful = '<p>Комиссия не меняется с 2024 года. Сервис не работает в США.</p>';
    const body = `<p>Для вас это ничего не меняет.</p>${useful}<ul><li>Не покупаете рекламу: вам ничего.</li><li>В США сервис недоступен.</li></ul><p>Делать ничего не нужно.</p>`;
    assert.deepEqual(noImpactPhrases(useful), []);
    assert.deepEqual(await guardNoImpact(body, { rewrite: async () => body }), { body: `${useful}<ul><li>В США сервис недоступен.</li></ul>`, phrases: [] });
    const brief = parseBrief(JSON.stringify({ what: 'News', cases: [{ who: 'first', effect: 'Ничего' }, { who: 'second', effect: 'Для вас ничего не меняется' }, { who: 'third', effect: 'Не работает в США' }] }));
    const prompt = briefBlock(brief).join('\n');
    assert.doesNotMatch(prompt, /- first:|- second:/);
    assert.match(prompt, /- third: Не работает в США/);
  }
});
