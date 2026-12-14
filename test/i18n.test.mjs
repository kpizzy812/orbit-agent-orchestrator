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
