import test from 'node:test';
import assert from 'node:assert/strict';
import { createVastSession, VALID_PRESETS, vastAgentEnv, vastUnitBase } from '../src/vast/vast-session.mjs';

test('Vast session starts only a named preset and waits for a model answer', async () => {
  const calls = [];
  const session = createVastSession({
    unit: 'orbit-vast',
    exec: async (cmd, args) => { calls.push([cmd, ...args]); return { stdout: '' }; },
    status: async () => ({ ready: true, failed: null, exhausted: false, gpu: 'RTX', dph_now: 1.5 }),
    warmup: async () => { calls.push(['warmup']); },
    configureBudget: async (usd) => { calls.push(['budget', usd]); },
    sleep: async () => {},
  });
  assert.deepEqual(VALID_PRESETS, ['coder', 'eco', 'max']);
  await assert.rejects(session.start('invalid'), /preset/i);
  const ready = await session.start('coder', { budgetUsd: 5 });
  assert.equal(ready.gpu, 'RTX');
  assert.deepEqual(calls, [
    ['budget', 5],
    ['systemctl', 'start', 'orbit-vast@coder.service'],
    ['warmup'],
  ]);
});

test('Vast session reports startup failure and stops the unit', async () => {
  const calls = [];
  const session = createVastSession({
    unit: 'orbit-vast',
    exec: async (cmd, args) => { calls.push([cmd, ...args]); return { stdout: '' }; },
    status: async () => ({ ready: false, failed: 'vLLM crashed', exhausted: false }),
    warmup: async () => { throw new Error('must not warm up'); },
    configureBudget: async () => {},
    sleep: async () => {},
  });
  await assert.rejects(session.start('eco'), /vLLM crashed/);
  assert.deepEqual(calls, [
    ['systemctl', 'start', 'orbit-vast@eco.service'],
    ['systemctl', 'stop', 'orbit-vast@eco.service'],
  ]);
});

test('Vast CLI gets only local proxy credentials, never paid Claude credentials', () => {
  const env = vastAgentEnv({ ANTHROPIC_API_KEY: 'paid', CLAUDE_CODE_OAUTH_TOKEN: 'oauth',
    ANTHROPIC_AUTH_TOKEN: 'old', ANTHROPIC_BASE_URL: 'https://old.example' });
  assert.equal(env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:4000');
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, 'local-vast-proxy');
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
  assert.equal(env.ANTHROPIC_MODEL, 'workbench-model');
});

test('Vast unit template: orbit-vast by default, agy-vast only where just the old unit is installed, env override', () => {
  const has = (...files) => (p) => files.includes(p);
  assert.equal(vastUnitBase({}, has()), 'orbit-vast');
  assert.equal(vastUnitBase({}, has('/etc/systemd/system/agy-vast@.service')), 'agy-vast');
  assert.equal(vastUnitBase({}, has('/etc/systemd/system/agy-vast@.service', '/etc/systemd/system/orbit-vast@.service')), 'orbit-vast');
  assert.equal(vastUnitBase({ ORBIT_VAST_UNIT: 'my-vast' }, has()), 'my-vast');
  assert.equal(vastUnitBase({ ORBIT_VAST_UNIT: 'bad;unit' }, has()), 'orbit-vast');
});
