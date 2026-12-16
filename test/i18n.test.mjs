import test from 'node:test';
import assert from 'node:assert/strict';
import { t, data, locale, format } from '../src/i18n.mjs';

test('English is the default and the English text is the key', () => {
  assert.equal(locale({}), 'en');
  assert.equal(t('Hello {name}', { name: 'Ada' }, {}), 'Hello Ada');
  assert.equal(t('No params {x}', undefined, {}), 'No params {x}');
  assert.equal(format('{a}-{b}', { a: 1 }), '1-{b}');
});

test('data() returns the English value when no catalog overrides it', () => {
  assert.deepEqual(data('x.y', ['yes'], {}), ['yes']);
  assert.equal(data('x.y', 'fallback', { ORBIT_LANG: 'xx' }), 'fallback');
});

test('an unknown or missing catalog falls back to English text', () => {
  assert.equal(t('Only English {n}', { n: 2 }, { ORBIT_LANG: 'ru' }), 'Only English 2');
});

test('language follows the request, ORBIT_LANG overrides, other env objects stay English', async () => {
  const { locale, localeFromTelegram, setDefaultLocale, withLocale, t } = await import('../src/i18n.mjs');
  const saved = process.env.ORBIT_LANG; delete process.env.ORBIT_LANG;
  try {
    assert.equal(localeFromTelegram('ru'), 'ru'); assert.equal(localeFromTelegram('ru-RU'), 'ru');
    assert.equal(localeFromTelegram('en'), 'en'); assert.equal(localeFromTelegram(undefined), 'en'); assert.equal(localeFromTelegram('uk'), 'en');
    setDefaultLocale('en');
    assert.equal(locale(), 'en');
    assert.equal(withLocale('ru', () => locale()), 'ru');
    assert.equal(withLocale('ru', async () => { await null; return locale(); }) instanceof Promise, true);
    assert.equal(await withLocale('ru', async () => { await new Promise(r => setTimeout(r, 5)); return locale(); }), 'ru');
    setDefaultLocale('ru');
    assert.equal(locale(), 'ru', 'background work uses the owner language');
    assert.equal(withLocale('en', () => locale()), 'en');
    assert.equal(locale({}), 'en', 'a caller-supplied env never inherits the request language');
    process.env.ORBIT_LANG = 'en';
    assert.equal(withLocale('ru', () => locale()), 'en', 'explicit ORBIT_LANG wins');
    assert.equal(locale({ ORBIT_LANG: 'ru' }), 'ru');
    process.env.ORBIT_LANG = 'ru';
    assert.equal(withLocale('en', () => locale()), 'ru');
    delete process.env.ORBIT_LANG;
    assert.equal(withLocale('ru', () => t('Interrupt')), '\u041f\u0435\u0440\u0435\u0431\u0438\u0442\u044c');
    assert.equal(withLocale('en', () => t('Interrupt')), 'Interrupt');
  } finally { setDefaultLocale('en'); if (saved === undefined) delete process.env.ORBIT_LANG; else process.env.ORBIT_LANG = saved; }
});
