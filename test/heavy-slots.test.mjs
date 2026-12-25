import test from 'node:test';
import assert from 'node:assert/strict';
import { createHeavySlots } from '../src/remote/heavy-slots.mjs';

test('this server takes no more heavy runs than its limit; an ended run frees its slot; a restart counts anew', () => {
  const running = new Set(['a', 'b', 'c']);
  const slots = createHeavySlots({ limit: () => 2, live: key => running.has(key) });
  assert.deepEqual([slots.claim('a'), slots.claim('b'), slots.claim('c')], [true, true, false]);
  assert.equal(slots.claim('a'), true, 'a run keeps its own slot');
  running.delete('a');
  assert.equal(slots.claim('c'), true);
  slots.release('c');
  assert.equal(slots.count(), 1);
  assert.equal(createHeavySlots({ limit: () => 2, live: () => true }).count(), 0);
});
