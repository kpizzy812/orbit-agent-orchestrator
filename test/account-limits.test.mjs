import test from 'node:test';
import assert from 'node:assert/strict';

process.env.ORBIT_LANG = 'en';
const { accountLimitLine } = await import('../src/bot/account-limits.mjs');
const { withLocale } = await import('../src/i18n.mjs');

const NOW = Date.parse('2026-12-26T12:00:00Z'), MIN = 60_000, HOUR = 60 * MIN;
const window = (used, resetsAt, at = NOW - 5 * MIN) => ({ used, resetsAt, at });
const usage = (fiveHour, week, at = NOW - 5 * MIN) => ({ fiveHour, week, at });
const line = (extra) => accountLimitLine({ id: 'default', now: NOW, tz: 'UTC', ...extra });

test('a current reading: what is left, both resets and the time of the reading', () => {
  const u = usage(window(0.4, NOW + 2 * HOUR), window(0.1, NOW + 72 * HOUR));
  assert.equal(line({ usage: u }), 'Main account default, left: 5 hours 60% (resets 14:00); week 90% (resets 29.12 12:00). Reading of 11:55.');
  assert.match(line({ usage: u, reserve: true, id: 'second' }), /^Reserve account second, left: 5 hours 60%/);
});

test('an old reading is named as old, a reset window has no figure', () => {
  const at = NOW - 3 * HOUR;
  const text = line({ usage: usage(window(0.98, NOW - HOUR, at), window(0.5, NOW + 72 * HOUR, at), at) });
  assert.equal(text, 'Main account default, left: 5 hours reset after the reading of 09:00, not measured since; week 50% by an old reading of 09:00 (resets 29.12 12:00).');
});

test('no reading: said so, without a zero', () => {
  assert.equal(line({}), 'Main account default: no limit reading yet.');
  const one = line({ usage: usage(window(0.2, NOW + HOUR), null) });
  assert.match(one, /5 hours 80% \(resets 13:00\); week no reading\. Reading of 11:55\./);
  assert.doesNotMatch(line({}) + one, /(^|\D)0%/);
});

test('at the limit: said so, with a used up window and a remainder under one percent told apart', () => {
  const u = usage(window(1, NOW + HOUR), window(0.996, NOW + 72 * HOUR));
  assert.match(line({ usage: u, limitedUntil: NOW + HOUR }), /^Main account default: at its limit until 13:00; left: 5 hours 0%, used up \(resets 13:00\); week <1% /);
  assert.equal(line({ limitedUntil: NOW + HOUR }), 'Main account default: at its limit until 13:00; no limit reading yet.');
});

test('the Russian text', () => {
  delete process.env.ORBIT_LANG; // the forced language would win over the request's
  const text = withLocale('ru', () => line({ usage: usage(window(0.4, NOW + 2 * HOUR), null) }));
  process.env.ORBIT_LANG = 'en';
  assert.match(text, /\u041e\u0441\u043d\u043e\u0432\u043d\u043e\u0439 \u0430\u043a\u043a\u0430\u0443\u043d\u0442 default, \u043e\u0441\u0442\u0430\u043b\u043e\u0441\u044c: 5 \u0447\u0430\u0441\u043e\u0432 60% \(\u0441\u0431\u0440\u043e\u0441 14:00\)/);
  assert.doesNotMatch(text, /left|reading|resets/);
});
