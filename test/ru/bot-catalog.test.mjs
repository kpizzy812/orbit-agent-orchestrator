// Private: every t('...') / data('...') key used by src/bot/bot.mjs exists in the Russian catalog.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { runtimeCatalog } from './catalog.mjs';

const dir = new URL('../../src/locales/ru/', import.meta.url);
const skip = !fs.existsSync(dir);
const CALL = /(?<![\w.$])(t|data|langData)\(\s*('(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\$]|\\.)*`)/g;

test('every t()/data() key of bot.mjs is in the ru catalog', { skip }, async () => {
  const catalog = await runtimeCatalog();
  const src = fs.readFileSync(new URL('../../src/bot/bot.mjs', import.meta.url), 'utf8');
  const missing = [];
  let seen = 0;
  for (const m of src.matchAll(CALL)) {
    const key = Function(`return ${m[2]}`)();
    seen++;
    if (!(key in catalog)) missing.push(key.slice(0, 80));
  }
  assert.ok(skip || seen > 400);
  assert.deepEqual(missing, []);
});

test('ru catalog entries keep the placeholders of their English key', { skip }, async () => {
  const catalog = skip ? {} : (await import(new URL('bot.mjs', dir).href)).default;
  const names = (s) => [...new Set([...String(s).matchAll(/\{(\w+)\}/g)].map((m) => m[1]))].sort().join();
  const bad = Object.entries(catalog).filter(([k, v]) => typeof v === 'string' && !k.startsWith('bot.') && names(k) !== names(v)).map(([k]) => k.slice(0, 80));
  assert.deepEqual(bad, []);
});

test('ru locale keeps the original Russian strings and the Russian generic-title regex', { skip }, async () => {
  const { t, data } = await import('../../src/i18n.mjs');
  const env = { ORBIT_LANG: 'ru' };
  assert.equal(t('⬅️ Menu', undefined, env), '⬅️ Меню');
  assert.equal(t('photo', undefined, env), 'фото');
  assert.equal(t('📂 <b>Choose a project</b>{note}\nCurrent: <code>{cur}</code>', { note: '', cur: 'x' }, env), '📂 <b>Выбери проект</b>\nТекущий: <code>x</code>');
  const generic = data('bot.genericHint', /^Voice$/i, env);
  assert.ok(generic.test('ГС') && generic.test('Файл') && !generic.test('Voice'));
});
