import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.ORBIT_LANG = 'en';
const { createAutonomy } = await import('../src/orchestra/autonomy.mjs');

function setup(t, config = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bi-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const clock = { at: Date.UTC(2027, 0, 1) }, s = { generation: 'g', enabled: true };
  const a = createAutonomy({ s, state: { jobs: {} }, now: () => clock.at, save() {}, visible: () => true, projects: () => ['app'], sessions: () => [], agents: () => [], canRun: () => false, leaderIdle: () => false,
    dispatch() {}, plan() {}, holder: () => null, requestBatch() {}, config: () => config, shift: { dir } });
  a.toggle(true);
  return { a, s, dir, clock, open: () => s.autonomy.items.filter(x => x.status === 'todo').map(x => [x.triage, x.title]) };
}
const REPORT = '**Needs decision**\n- Risk: the Windows build was not checked at all\n- Should the branch keep the old cover or the new one?\n\n**Next steps**\n- Measure the loading time on a slow phone';

test('by default only a real question of a report reaches the backlog, as the owner\'s', t => {
  const h = setup(t);
  h.a.intakeReport('app', REPORT, 'task:1');
  h.a.intakeReport('app', 'ORBIT_FOLLOWUP {"title":"Parallelize the slow integration tests","kind":"next"}', 'task:2');
  assert.deepEqual(h.open(), [['owner', 'Should the branch keep the old cover or the new one?']]);
  h.a.intakeReport('app', 'ORBIT_FOLLOWUP {"title":"Should I merge the branch now or wait for a check?","kind":"decision"}', 'task:3');
  assert.equal(h.open().length, 1, 'merging has its own approval');
  h.clock.at += 8 * 86_400_000;
  h.a.store.prune();
  assert.deepEqual(h.open(), [], 'an old question does not stay for ever');
  const old = setup(t, { intake: { reports: true } });
  old.a.intakeReport('app', REPORT, 'task:1');
  assert.deepEqual(old.open().map(x => x[0]), ['proposed', 'proposed']);
});

test('cleanup writes the list first, touches only collected proposals, and can be undone', t => {
  const config = { intake: { reports: true } }, h = setup(t, config);
  h.a.intakeReport('app', REPORT, 'task:1');
  config.intake.reports = false;
  h.a.intakeReport('app', '**Needs decision**\n- Which of the two servers should we rent or keep?', 'task:2');
  h.a.store.add({ project: 'app', title: 'Added by hand on purpose', brief: 'x', impact: 1 }, () => true);
  const before = h.open();
  const { count, file } = h.a.cleanup();
  assert.equal(count, 2);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).length, 2);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(h.open().map(x => x[0]).sort(), ['accepted', 'owner']);
  assert.deepEqual(h.a.cleanup(), { count: 0, file: null });
  h.clock.at += 8 * 86_400_000;
  assert.equal(h.a.restoreCleanup(), 2);
  h.a.store.prune();
  assert.deepEqual(h.open(), before.filter(x => x[0] !== 'owner'));
  assert.equal(h.a.restoreCleanup(), 0);
});
