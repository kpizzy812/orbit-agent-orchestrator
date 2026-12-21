import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBacklog } from '../src/orchestra/backlog.mjs';

const visible = key => ['app', 'other'].includes(key);
const task = (extra = {}) => ({ project: 'app', title: 'Improve onboarding', brief: 'Add a local test', depositImpact: 5, ...extra });

test('backlog retains priority, dependencies and claims across reloads', () => {
  const state = {};
  let disk;
  const options = { save: () => { disk = JSON.stringify(state); }, now: () => 10 };
  const store = createBacklog(state, options);
  const first = store.add(task(), visible);
  const later = store.add(task({ dependsOn: [first.id], depositImpact: 50 }), visible);
  const other = store.add(task({ project: 'other', depositImpact: 10 }), visible);
  assert.deepEqual(store.candidates(visible).map(x => x.id), [other.id, first.id]);
  assert.throws(() => store.update({ id: first.id, dependsOn: [later.id] }, visible), /Circular/);
  assert.throws(() => store.update({ id: first.id, dependsOn: [other.id] }, visible), /same project/);
  const claimed = store.claim(first.id, visible, 'g');
  assert.throws(() => store.claim(first.id, visible, 'g'), /not available/);
  assert.equal(store.progress(first.id, 'stale-run', 'done'), null);
  const recovered = createBacklog(JSON.parse(disk), { save() {} });
  assert.equal(recovered.list(visible, { status: 'running' }).items[0].run.id, claimed.run.id);
  recovered.progress(first.id, claimed.run.id, 'done');
  assert.deepEqual(recovered.candidates(visible).map(x => x.id), [later.id, other.id]);
  assert.deepEqual(recovered.list(key => key === 'other').items.map(x => x.id), [other.id]);
});

test('decision journal distinguishes numerical forecasts, due reviews and observations', () => {
  let clock = 10;
  const store = createBacklog({}, { save() {}, now: () => clock });
  const entry = store.decision({ project: 'app', decision: 'Fix signup error', why: 'Users cannot continue', metric: 'weekly first deposits', expected: 12, checkAt: 20 }, visible);
  assert.equal(store.journal(visible, {due:true}).total, 0);
  clock = 20;
  assert.equal(store.journal(visible, {due:true}).total, 1);
  assert.throws(() => store.decision({id:entry.id, actual:10}, () => false), /not found/);
  const reviewed = store.decision({ id: entry.id, actual: 10, evidence: 'Weekly internal report', lesson: 'Traffic was below baseline' }, visible);
  assert.equal(reviewed.delta, -2);
  assert.equal(store.journal(visible, {due:true}).total, 0);
  assert.equal(store.journal(visible).entries[0].lesson, reviewed.lesson);
});

test('store rejects sensitive briefs, invalid transitions and rolls back a failed save', () => {
  const state = {};
  let fail = false;
  const store = createBacklog(state, { save() { if (fail) throw Error('disk error'); } });
  assert.throws(() => store.add(task({ brief: 'Push the branch' }), visible), /stay local/);
  assert.throws(() => store.add(task({ depositImpact: Infinity }), visible), /finite/);
  const row = store.add(task(), visible);
  assert.throws(() => store.update({ id: row.id, status: 'done' }, visible), /engine/);
  fail = true;
  assert.throws(() => store.claim(row.id, visible, 'g'), /disk error/);
  assert.equal(store.list(visible).items[0].status, 'todo');
});
