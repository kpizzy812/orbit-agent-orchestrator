process.env.ORBIT_LANG = 'en';
import test from 'node:test';
import assert from 'node:assert/strict';
import { withRetry } from '../src/bot/tg-retry.mjs';

const limited = { ok: false, error_code: 429, description: 'Too Many Requests: retry after 5', parameters: { retry_after: 5 } };
const opts = (waits) => ({ sleep: async (ms) => { waits.push(ms); }, jitter: () => 100 });

test('429 then success on the second attempt waits retry_after + jitter', async () => {
  const waits = []; let n = 0;
  const data = await withRetry(async () => (++n === 1 ? limited : { ok: true, result: 1 }), opts(waits));
  assert.equal(data.ok, true); assert.equal(n, 2); assert.deepEqual(waits, [5100]);
});

test('retry_after is parsed from the description when parameters are missing', async () => {
  const waits = []; let n = 0;
  const data = await withRetry(async () => (++n === 1 ? { ok: false, description: 'Too Many Requests: retry after 7' } : { ok: true }), opts(waits));
  assert.equal(data.ok, true); assert.deepEqual(waits, [7100]);
});

test('attempts exhausted returns the last 429 response', async () => {
  const waits = []; let n = 0;
  const data = await withRetry(async () => { n++; return limited; }, { ...opts(waits), attempts: 4 });
  assert.equal(data.ok, false); assert.equal(n, 4); assert.equal(waits.length, 3);
});

test('other errors are not retried', async () => {
  let n = 0;
  const data = await withRetry(async () => { n++; return { ok: false, error_code: 400, description: 'Bad Request' }; }, opts([]));
  assert.equal(n, 1); assert.equal(data.error_code, 400);
});
