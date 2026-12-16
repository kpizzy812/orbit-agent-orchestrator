import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMemory } from '../src/orchestra/memory-core.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'memory-out-'));
  const m = createMemory(dir, { log: () => {} });
  t.after(() => { m.close(); rmSync(dir, { recursive: true, force: true }); });
  let n = 0;
  return {
    m,
    finish: (answer, ok, outcome) => m.finish({ project: 'A', agent: 'alpha', taskId: ++n, ok, answer, outcome }),
    ctx: () => m.context({ project: 'A', agent: 'beta', query: 'x' }),
    stats: () => JSON.parse(m.command('A', 'stats')),
  };
}

test('an owner stop is its own outcome: not a failure, no warning, no lessons', t => {
  const { finish, ctx, stats, m } = fixture(t);
  for (let i = 0; i < 6; i++) finish('Stopped', false, 'stopped');
  assert.deepEqual(stats().results, { stopped: 6 });
  assert.doesNotMatch(ctx(), /Repeated failures/);
  assert.equal(m.command('A', 'list'), 'No entries.'); // no diagnostic tips from stops
  // Stops do not push real failures out of the 10-run window and do not dilute them either.
  finish('timeout', false);
  for (let i = 0; i < 12; i++) finish('Stopped', false, 'stopped');
  finish('Timed out again', false);
  assert.match(ctx(), /Repeated failures.*timeout/);
});

test('failure categories and the warning only for real repeated failures', t => {
  const { finish, ctx, stats } = fixture(t);
  finish('429 Too Many Requests: usage limit reached', false);
  finish('Error: connect ECONNREFUSED 127.0.0.1:5432', false);
  finish('HTTP 401 Unauthorized', false);
  finish('', false);
  finish('CLI error', false);
  finish('something odd happened', false);
  finish('all fine', true);
  assert.deepEqual(stats().results, { quota: 1, network: 1, auth: 1, no_answer: 2, failure: 1, success: 1 });
  assert.match(ctx(), /Repeated failures.*no_answer/);
  assert.doesNotMatch(ctx(), /Repeated failures.*(quota|network|auth)/);
});

test('one failure, or failures spread over categories, give no warning', t => {
  const { finish, ctx } = fixture(t);
  finish('timeout', false);
  finish('EACCES', false);
  finish('fine', true);
  assert.doesNotMatch(ctx(), /Repeated failures/);
});
