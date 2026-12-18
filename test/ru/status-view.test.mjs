// Russian wording of the compact status (privacy lint allows Cyrillic here).
import test from 'node:test';
import assert from 'node:assert/strict';
process.env.ORBIT_LANG = 'ru';
const { humanDuration, renderStatus } = await import('../../src/bot/status-view.mjs');

test('Russian durations and default-model label', () => {
  assert.equal(humanDuration(120), '2 мин');
  assert.equal(humanDuration(3900), '1 ч 05 мин');
  assert.equal(humanDuration(5), '5 сек');
  assert.match(renderStatus({ title: 'Т', project: 'p', model: 'модель по умолчанию', elapsedSec: 61 }), /1 мин/);
});
