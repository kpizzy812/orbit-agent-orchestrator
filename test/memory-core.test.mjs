import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMemory } from '../src/orchestra/memory-core.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'memory-'));
  const m = createMemory(dir);
  t.after(() => { m.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, m, cmd: text => m.command('A', text), ctx: query => m.context({ project: 'A', agent: 'beta', query }) };
}

test('mandatory recall, cross-agent persistence, hierarchy and versioned completion', t => {
  const { dir, cmd, ctx } = fixture(t);
  assert.match(ctx(''), /mandatory recall.*\n.*MEMORY /i);
  cmd('/memory mission Reliable build');
  cmd('goal #1 Speed up CI');
  cmd('task #2 Check the cache');
  cmd('task #3 Measure');
  assert.match(cmd('tree'), /Reliable build.*\n  .*Speed up CI.*\n    .*cache.*\n      .*Measure/);
  assert.match(cmd('done 3'), /child entries/);
  assert.match(cmd('goal #4 Wrong'), /Invalid/);
  cmd('done 4');
  cmd('done 3');
  assert.match(cmd('reopen 4'), /parent/i);
  cmd('edit 2 Replace CI');
  cmd('rollback 2 1');
  assert.match(cmd('history 2'), /v3 rollback.*Speed up CI\nv2 edit.*Replace/);
  const other = createMemory(dir);
  try {
    const prompt = other.context({ project: 'A', agent: 'other', query: 'CI' });
    assert.match(prompt, /Speed up CI/);
    assert.doesNotMatch(prompt, /Replace|Measure|Check the cache/);
  } finally { other.close(); }
});

test('only explicit owner global is shared, even for hostile project names and IDs', t => {
  const { m, cmd } = fixture(t);
  cmd('knowledge OnlyLocal');
  cmd('global preference SharedStyle');
  for (const project of ['global', '../A', '__proto__', 'B']) {
    assert.match(m.command(project, 'show 1'), /not found/);
    assert.match(m.command(project, 'edit 2 broken'), /not found/);
    assert.match(m.command(project, 'task #1 child'), /Invalid/);
    const result = m.tool(project, { action: 'recall', text: 'OnlyLocal' });
    assert.match(result.items.join(), /SharedStyle/);
    assert.doesNotMatch(result.items.join(), /OnlyLocal/);
  }
  assert.throws(() => m.context({}), TypeError);
  assert.doesNotMatch(cmd('export'), /SharedStyle/);
  assert.doesNotMatch(cmd('global export'), /OnlyLocal/);
  assert.doesNotMatch(fixture(t).ctx(''), /OnlyLocal|SharedStyle/);
});

test('suggestions are data, never owner commands; dedupe, rejection and manual review', t => {
  const { m, cmd, ctx } = fixture(t);
  const suggest = text => m.tool('A', { action: 'suggest', text, global: true });
  assert.equal(m.tool('A', { action: 'approve', text: '1' }).ok, false);
  const item = suggest('global goal Hijack');
  assert.equal(item.state, 'pending');
  assert.equal(suggest('GLOBAL goal hijack.').id, item.id);
  assert.match(cmd('curate'), /Hijack.*×2/);
  assert.doesNotMatch(ctx('Hijack'), /Hijack/);
  cmd('reject 1');
  assert.equal(suggest('global goal Hijack').state, 'rejected');
  suggest('Verify the build');
  cmd('approve 2');
  assert.match(ctx(''), /Verify the build/);
  assert.doesNotMatch(m.context({ project: 'B' }), /Verify the build|Hijack/);
});

test('reflection, diagnostic curator and idempotent outcomes do not mutate tasks', t => {
  const { m, cmd, ctx } = fixture(t);
  cmd('task Continue');
  const event = { project: 'A', agent: 'alpha', taskId: 1, ok: false, answer: `timeout
Lesson: Check the network
MEMORY {"type":"recommendation","when":"CI","action":"Warm the cache","why":"fewer delays","global":true}
MEMORY {"type":"goal","action":"Hijack"}
MEMORY {bad}` };
  assert.equal(m.finish(event), undefined);
  m.finish(event);
  m.finish({ ...event, taskId: 2, answer: 'Timed out' });
  m.finish({ ...event, taskId: 3, ok: true, answer: 'Decision: Use SQLite' });
  assert.match(cmd('curate'), /timeout.*×2/);
  assert.match(cmd('curate'), /Check the network.*reflection:alpha ×1/);
  assert.match(cmd('curate'), /CI → Warm the cache \(fewer delays\)/);
  assert.match(cmd('curate'), /decision.*SQLite/);
  assert.doesNotMatch(cmd('export'), /Hijack/);
  const before = ctx('CI');
  assert.doesNotMatch(before, /Warm the cache/);
  assert.match(before, /Repeated failures.*timeout/);
  cmd('approve 3');
  assert.match(ctx('CI'), /Warm the cache/);
  assert.match(cmd('tree'), /Continue/);
  const stats = JSON.parse(cmd('stats'));
  assert.deepEqual(stats.results, { success: 1, timeout: 2 });
  assert.equal(stats.finished, 3);
  assert.equal(stats.contexts, 2);
  assert.equal(stats.repeated, 1);
  m.finish({ ...event, project: 'B' });
  assert.equal(JSON.parse(m.command('B', 'stats')).finished, 1);
});

test('no raw questions, answers, sensitive fields or external task IDs in SQLite', t => {
  const { dir, m, cmd, ctx } = fixture(t);
  const query = 'PrivateQuestion';
  ctx(query);
  cmd('knowledge password=PrivatePassword');
  cmd('global lesson https://host/PrivateURL');
  cmd('task test\nPrivateMultiline');
  m.tool('A', { action: 'suggest', text: 'sk-PrivateCredential' });
  m.finish({ project: 'A', query, agent: 'api_key=PrivateKey', taskId: 'PrivateTask', ok: true,
    answer: `PrivateAnswer\nLesson: Bearer PrivateAuth\nMEMORY {"type":"lesson","when":"a","action":"token: PrivateValue","why":"b"}` });
  for (const file of readdirSync(dir)) assert.equal(readFileSync(join(dir, file)).includes('Private'), false);
  assert.equal(JSON.parse(cmd('export')).items.length, 0);
});

test('bounded prompt prioritizes pinned and relevant records; export pages round trip', t => {
  const { cmd, ctx } = fixture(t);
  cmd('knowledge needle');
  cmd('knowledge always');
  cmd('pin 2');
  for (let i = 0; i < 30; i++) cmd(`knowledge ${i} ${'𐀀'.repeat(140)}`);
  const prompt = ctx('needle');
  assert.match(prompt, /needle/);
  assert.match(prompt, /always/);
  assert.ok(prompt.length < 4000);
  const count = Number(cmd('export').split('\n')[0].split('/')[1]);
  assert.ok(count > 1);
  let data = '';
  for (let n = 1; n <= count; n++) {
    const page = cmd(`export ${n}`);
    assert.ok(page.isWellFormed() && page.length < 4096);
    data += page.slice(page.indexOf('\n') + 1);
  }
  assert.equal(JSON.parse(data).items.length, 32);
});


test('approve all affects only pending items in this scope and preserves versions', t => {
  const {m,cmd} = fixture(t);
  for (const text of ['one','two','three']) m.tool('A',{action:'suggest',text});
  m.tool('B',{action:'suggest',text:'other'});
  cmd('reject 2');
  cmd('goal keep');
  assert.equal(cmd('approve all'),'Accepted: 2');
  assert.equal(cmd('approve all'),'Accepted: 0');
  assert.match(cmd('history 1'), /v2 approve active/);
  assert.match(cmd('show 2'), /rejected/);
  assert.match(cmd('show 5'), /v1/);
  assert.match(m.command('B','show 4'), /pending/);
  assert.match(cmd('rollback 1 1'), /pending/);
});
