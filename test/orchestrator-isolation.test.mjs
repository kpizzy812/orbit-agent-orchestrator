import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMemory } from '../src/orchestra/memory-core.mjs';
import { createScheduler } from '../src/orchestra/orchestra-scheduler.mjs';
import { createSoul } from '../src/orchestra/soul.mjs';
import { createRunnerHub } from '../src/hosted/runner-hub.mjs';

// Each tenant orchestrator owns its data dir (the worker's HOME). Two tenants, two dirs.
function tenants(t) {
  const mk = (n) => { const d = mkdtempSync(join(tmpdir(), `tenant-${n}-`)); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };
  return [mk('a'), mk('b')];
}
const ctx = (m, query) => m.context({ project: 'P', agent: 'claude', query });

test('memory of one tenant orchestrator never appears in another', (t) => {
  const [a, b] = tenants(t);
  const ma = createMemory(a), mb = createMemory(b);
  try {
    ma.command('P', '/memory mission Zebramission');
    ma.command('P', 'goal #1 Zebragoal');
    assert.match(ctx(ma, "Zebramission status"), /Zebramission/);
    assert.doesNotMatch(ctx(mb, ""), /Zebra/);
    assert.doesNotMatch(mb.command('P', 'tree'), /Zebra/);
    for (const f of readdirSync(b)) assert.ok(!readFileSync(join(b, f)).includes('Zebramission'));
    assert.equal(statSync(join(a, 'memory.sqlite')).mode & 0o077, 0);
  } finally { ma.close(); mb.close(); }
});

test('timers of one tenant are invisible and uncancellable from another', (t) => {
  const [a, b] = tenants(t);
  const sa = createScheduler(a), sb = createScheduler(b);
  const rec = sa.schedule({ minutes: 5, reason: 'tenant-a-timer' });
  assert.equal(sb.list().length, 0);
  assert.doesNotMatch(JSON.stringify(sb.list()), /tenant-a-timer/);
  sb.cancel(rec.id ?? sa.list()[0].id);
  assert.equal(sa.list().length, 1);
});

test('SOUL/style is per tenant and an owner SOUL is never used as a default', (t) => {
  const [a, b] = tenants(t);
  writeFileSync(join(a, 'SOUL.md'), 'OWNER-ONLY-STYLE talk like a pirate');
  const sa = createSoul({ dir: a }), sb = createSoul({ dir: b });
  assert.match(sa.context({ mode: 'work' }), /OWNER-ONLY-STYLE/);
  assert.doesNotMatch(sb.context({ mode: 'work' }), /OWNER-ONLY-STYLE/);
  assert.ok(readFileSync(join(b, 'SOUL.md'), 'utf8').length > 0);   // seeded from the shipped default
});

test('delegated agent work of a tenant orchestrator only reaches that tenant\'s runner', async () => {
  const hub = createRunnerHub();
  const reg = (tenant) => hub.enroll(hub.createEnrollment(tenant).code, { agents: ['claude', 'codex'] });
  const a = reg('A'), b = reg('B');
  for (const agent of ['claude', 'codex']) hub.submitJob('A', { agent, project: 'p', prompt: `A-${agent}` });
  assert.deepEqual(await hub.poll(b.token, { waitMs: 0 }), {});
  assert.equal((await hub.poll(a.token, { waitMs: 0 })).job.prompt, 'A-claude');
  // Owner (local) orchestrator is not a tenant: tenants cannot address it or its runner.
  assert.throws(() => hub.submitJob('A', { agent: 'claude', project: 'p', prompt: 'x', runnerId: 'owner' }), { code: 'not_found' });
});

test('tenant worker data dir derives from its own HOME, not the shared code or owner dir', async () => {
  const src = readFileSync(new URL('../src/bot/bot.mjs', import.meta.url), 'utf8');
  assert.match(src, /WORKER_MODE \? path\.join\(HOME, '\.local', 'share', 'agy-bot'\)/);
});
