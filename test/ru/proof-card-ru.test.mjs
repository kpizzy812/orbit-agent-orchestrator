// The proof card reads the same in Russian, and every text of it has a translation.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { withLocale } from '../../src/i18n.mjs';
import catalog from '../../src/locales/ru/proof-card.mjs';
import { assess, readReply, renderCard } from '../../src/bot/proof-card.mjs';

const source = (file) => fs.readFileSync(new URL(`../../src/${file}`, import.meta.url), 'utf8');
test('every key and every claim issue is translated, with the same parameters', () => {
  const CALL = /(?<![\w.$])(?:t|data)\(\s*('(?:[^'\\\n]|\\.)*')/g;
  const used = new Set([...source('bot/proof-card.mjs').matchAll(CALL)].map((m) => Function(`return ${m[1]}`)()));
  for (const m of source('orchestra/result-critic.mjs').matchAll(/issues(?:\.push\(|: \[)('(?:[^'\\]|\\.)*')/g)) if (!m[1].includes('No structured')) used.add(Function(`return ${m[1]}`)());
  assert.deepEqual([...used].filter((key) => !(key in catalog)), []);
  assert.deepEqual(Object.keys(catalog).filter((key) => !used.has(key)), []);
  const params = (text) => (text.match(/\{\w+\}/g) || []).sort();
  for (const [key, value] of Object.entries(catalog)) if (typeof value === 'string') assert.deepEqual(params(value), params(key), key);
});

test('a key shared with another catalog has one translation', async () => {
  const dir = new URL('../../src/locales/ru/', import.meta.url);
  for (const file of fs.readdirSync(dir).filter((f) => f !== 'proof-card.mjs')) {
    const other = (await import(new URL(file, dir))).default;
    for (const key of Object.keys(catalog)) if (key in other) assert.equal(catalog[key], other[key], `${file}: ${key}`);
  }
});

test('the card is Russian for a Russian owner and understands Russian sections', () => {
  const forced = process.env.ORBIT_LANG;
  delete process.env.ORBIT_LANG;
  try {
    withLocale('ru', () => {
      const reply = 'Вход запоминает имя.\n\n**Не проверено:**\n- оплата\n\nНужно от тебя: новый ключ.\n\nВыкатывать?';
      const said = readReply(reply);
      assert.deepEqual([said.summary, said.unchecked, said.needs, said.question], [['Вход запоминает имя.'], ['оплата'], ['новый ключ.'], 'Выкатывать?']);
      const { text } = renderCard(assess({ run: { reported: true, commands: [{ kind: 'test', command: 'npm test', exitCode: 1, dir: '', broad: true, parts: ['npm test'], at: 1, tests: { passed: 3, failed: 1 } }] }, changes: null, reply }));
      assert.match(text, /Есть расхождения[\s\S]*прошло 3, упало 1[\s\S]*Не проверено[\s\S]*Нужно от тебя/);
      assert.doesNotMatch(text.replace(/npm test|git|<[^>]+>/g, ''), /[A-Za-z]{3,}/);
    });
  } finally { if (forced !== undefined) process.env.ORBIT_LANG = forced; }
});
