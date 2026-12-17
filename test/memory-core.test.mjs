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
    const result = m.tool(project, { action: 'recall', text: 'OnlyLocal SharedStyle' });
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
  // The same agent repeating itself within the hour is one signal, not two: no self-activation.
  assert.match(cmd('curate'), /Hijack.*×1/);
  assert.doesNotMatch(ctx('Hijack'), /Hijack/);
  cmd('reject 1');
  assert.equal(suggest('global goal Hijack').state, 'rejected');
  suggest('Verify the build');
  cmd('approve 2');
  assert.match(ctx('Verify the build'), /Verify the build/);
  assert.doesNotMatch(m.context({ project: 'B' }), /Verify the build|Hijack/);
});

test('owner corrections replace the pending wording and preserve its history', t => {
  const { m, cmd } = fixture(t);
  const text = 'Keep draft summaries for seven days';
  const { id } = m.tool('A', { action: 'suggest', text });
  const correction = 'Never keep draft summaries for seven days';
  cmd('recommendation ' + correction);
  assert.match(cmd('history ' + id), /v1 create pending .*Keep draft/);
  const recalled = m.tool('A', { action:'recall', text:'draft summaries' }).items;
  assert.equal(recalled.length, 1);
  assert.ok(recalled[0].endsWith(correction));
});

test('suggest and reflection share a task signal, independent tasks still count', t => {
  const { m, cmd } = fixture(t);
  const text = 'Refresh test fixtures before comparing outputs';
  const suggest = taskId => m.tool('A', {action:'suggest', text}, taskId);
  const finish = taskId => m.finish({project:'A', agent:'alpha', taskId, ok:true, answer:'Lesson: ' + text});
  const {id} = suggest(10);
  finish(10);
  assert.match(cmd('show ' + id), /\[pending\].*×1/);
  assert.equal(suggest(11).state, 'active');
  finish(11);
  assert.match(cmd('show ' + id), /×2$/);
});

test('reflection does not double-count an unbound suggestion from the same hour', t => {
  const {m, cmd} = fixture(t);
  const text = 'Refresh test fixtures before comparing outputs';
  const {id} = m.tool('A', {action:'suggest', text});
  const finish = taskId => m.finish({project:'A', agent:'alpha', taskId, ok:true, answer:'Lesson: ' + text});
  finish(10);
  assert.match(cmd('show ' + id), /\[pending\].*×1/);
  finish(11);
  assert.match(cmd('show ' + id), /×2$/);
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
  // The same diagnostic tip from two different runs is a repeated signal: it activates by itself.
  assert.match(cmd('list recommendation'), /timeout.*\n?/i);
  assert.match(cmd('show 4'), /diagnostic ×2/);
  assert.match(cmd('show 4'), /\[active\]|^#4 recommendation v2/);
  assert.match(cmd('curate'), /Check the network.*reflection:alpha ×1/);
  assert.match(cmd('curate'), /CI → Warm the cache \(fewer delays\)/);
  assert.match(cmd('curate'), /decision.*SQLite/);
  assert.doesNotMatch(cmd('export'), /Hijack/);
  const before = ctx('CI');
  assert.doesNotMatch(before, /Warm the cache/);
  assert.match(before, /Repeated failures.*timeout/);
  cmd('approve 3');
  assert.match(ctx('CI'), /Warm the cache/);
  ctx('CI');
  assert.match(cmd('tree'), /Continue/);
  const stats = JSON.parse(cmd('stats'));
  assert.deepEqual(stats.results, { success: 1, timeout: 2 });
  assert.equal(stats.finished, 3);
  assert.equal(stats.contexts, 3);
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

test('recall: five unrelated requests pull different relevant cards, no match pulls nothing', t => {
  const { cmd } = fixture(t);
  for (const card of [
    'knowledge Deploys to production only after owner approval and a full backup',
    'lesson Cold CI builds take twice as long: measure without the cache',
    'preference Talk to the owner informally, no walls of text',
    'recommendation Commit locally to a working branch often; push and merge only with consent',
    'lesson Subscription limits reset weekly: check the limits before hunting for bugs',
    'knowledge Marketing outreach goes through the blogger base, offers go to the owner',
  ]) cmd(card);
  const recall = text => cmd(`recall ${text}`).split('\n').filter(Boolean);
  const asks = [
    ['how do we deploy to production, is a backup needed', /Deploys to production/],
    ['why is the cold build slow in CI', /Cold CI builds/],
    ['how informally should I talk, no walls of text', /Talk to the owner/],
    ['agents keep failing, check the subscription limits', /Subscription limits/],
    ['plan the blogger outreach', /Marketing outreach/],
  ];
  const sets = new Set();
  for (const [query, expected] of asks) {
    const lines = recall(query);
    assert.match(lines[0], expected, query);
    assert.ok(lines.length <= 3, query);
    sets.add(lines.join('|'));
  }
  assert.equal(sets.size, asks.length);
  assert.equal(cmd('recall what is the weather like in Paris'), 'No entries.');
  assert.equal(cmd('recall how is the and of'), 'No entries.');
});

test('curation: a lesson repeated by independent runs activates once; one run, one signal', t => {
  const { m, cmd } = fixture(t);
  const lesson = 'Lesson: restart the service in a separate last call when the agent session runs inside that service';
  const again = 'Lesson: when an agent runs inside a service, restart that service as a separate final call';
  const run = (id, answer) => m.finish({ project: 'A', agent: 'alpha', taskId: id, ok: true, answer });
  run(1, `${lesson}\n${again}`);
  assert.equal(cmd('list lesson').split('\n').length, 1);
  assert.match(cmd('show 1'), /\[pending\].*×1/);
  run(2, again);
  assert.match(cmd('history 1'), /auto-approve/);
  run(3, lesson);
  assert.equal(cmd('list').split('\n').length, 1);
  assert.match(cmd('recall restarting the service from an agent session'), /separate/);
});

test('outcomes: an owner stop is not a failure and does not trigger the warning', t => {
  const { m, ctx } = fixture(t);
  for (let id = 1; id <= 6; id++) m.finish({ project: 'A', agent: 'alpha', taskId: id, ok: false, answer: 'Stopped', outcome: 'stopped' });
  assert.deepEqual(JSON.parse(m.command('A', 'stats')).results, { stopped: 6 });
  assert.doesNotMatch(ctx('x'), /Repeated failures/);
  m.finish({ project: 'A', agent: 'alpha', taskId: 7, ok: false, answer: 'HTTP 429 rate limit' });
  m.finish({ project: 'A', agent: 'alpha', taskId: 8, ok: false, answer: 'quota exceeded' });
  assert.match(ctx('x'), /Repeated failures.*quota/);
});
