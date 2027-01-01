import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

process.env.ORBIT_LANG = 'en';
const { createOrchestra } = await import('../src/orchestra/orchestra.mjs');
const { readHead } = await import('../src/orchestra/result-critic.mjs');
const { createBacklog } = await import('../src/orchestra/backlog.mjs');
const { FALLBACK_GOAL, configPath, normalizeGoal, readInstallConfig, resolveGoal, scoreItem } = await import('../src/orchestra/goals.mjs');
const { guardCategory } = await import('../src/orchestra/autonomy-guard.mjs');
const { nightWindow, normalizeNight } = await import('../src/orchestra/night.mjs');
const { fingerprint, followups, parseReport, reportSignals, similarity } = await import('../src/orchestra/intake.mjs');
const { clampLines, digestLines, logLines, statusLines } = await import('../src/orchestra/autonomy-view.mjs');

const minute = 60_000;
const at = (h, m = 0, day = 23) => Date.UTC(2026, 11, day, h, m);

test('goals: presets, strict owner input, tolerant installation file, resolution order', () => {
  const { goal } = normalizeGoal({ type: 'stability', weight: 3 });
  assert.equal(goal.direction, 'down');
  assert.equal(goal.weight, 3);
  assert.throws(() => normalizeGoal({ type: 'stability', target: -1 }), /positive/);
  assert.throws(() => normalizeGoal({ type: 'fame' }), /Goal type/);
  const file = JSON.stringify({ goals: { default: { type: 'velocity' }, projects: { shop: { type: 'revenue', target: 500, weight: 99 }, '../x': { type: 'growth' } } },
    night: { from: '25:00', tz: 'Mars/Base', maxRuns: 3 }, intake: { reports: 'yes', checks: false }, schedule: 'night' });
  const { config, issues } = readInstallConfig('/any', { read: () => file });
  assert.equal(config.goals.shop.target, 500);
  assert.equal(config.goals.shop.weight, 1, 'an invalid weight is dropped, not fatal');
  assert.equal(config.goals['../x'], undefined);
  assert.equal(config.night.from, '23:00');
  assert.equal(config.night.maxRuns, 3);
  assert.deepEqual(config.intake, { checks: false });
  assert.equal(config.schedule, 'night');
  assert.ok(issues.length >= 4);
  assert.deepEqual(readInstallConfig('/missing', { read: () => { throw Object.assign(Error('no'), { code: 'ENOENT' }); } }), { config: {}, issues: [] });
  assert.equal(readInstallConfig('/bad', { read: () => '{' }).issues.length, 1);
  assert.equal(resolveGoal('shop', { file: config.goals }).type, 'revenue');
  assert.equal(resolveGoal('other', { file: config.goals }).type, 'velocity');
  assert.equal(resolveGoal('shop', { state: { shop: goal }, file: config.goals }).type, 'stability');
  assert.equal(resolveGoal('shop'), FALLBACK_GOAL);
  // A hosted tenant never inherits a configuration path outside its own data dir.
  assert.equal(configPath('/data/t1', { ORBIT_AUTONOMY_CONFIG: '/etc/admin.json' }), '/data/t1/autonomy.json');
  assert.equal(configPath('/data/t1', { ORBIT_AUTONOMY_CONFIG: '../t2/autonomy.json' }), '/data/t1/autonomy.json');
  assert.equal(configPath('/data/t1', { ORBIT_AUTONOMY_CONFIG: 'conf/a.json' }), '/data/t1/conf/a.json');
});

test('ranking is unit-free, keeps the legacy deposit order and resists inflated estimates', () => {
  const revenue = normalizeGoal({ type: 'revenue', target: 1000, weight: 2 }).goal;
  const stability = normalizeGoal({ type: 'stability', target: 2, weight: 2 }).goal;
  // Half of a revenue goal and half of a stability goal are worth the same.
  assert.equal(scoreItem({ impact: 500 }, revenue).score, scoreItem({ impact: 1 }, stability).score);
  // Legacy items without a goal keep their relative order.
  assert.ok(scoreItem({ depositImpact: 5 }, FALLBACK_GOAL).score > scoreItem({ depositImpact: 1 }, FALLBACK_GOAL).score);
  // Ten times the estimate is far less than ten times the score.
  const modest = scoreItem({ impact: 1000 }, revenue).score, inflated = scoreItem({ impact: 10_000 }, revenue).score;
  assert.ok(inflated < modest * 4);
  assert.equal(scoreItem({ impact: 5 }, normalizeGoal({ type: 'growth', weight: 0 }).goal).score, 0);
  assert.ok(scoreItem({ impact: 1, effort: 'S' }, stability).score > scoreItem({ impact: 1, effort: 'L' }, stability).score);
  assert.ok(scoreItem({ impact: 1, seen: 4 }, stability).score > scoreItem({ impact: 1 }, stability).score);
});

test('guard routes money, deletion, credentials, outreach and deploy to the owner but not ordinary dev work', () => {
  for (const [text, category] of [
    ['Pay the hosting invoice', 'money'], ['Buy a domain for the landing page', 'money'], ['Transfer funds to the new wallet', 'money'],
    ['Drop the users table and recreate it', 'deletion'], ['Run rm -rf build/ on the server', 'deletion'], ['Delete the old branches on origin', 'deletion'],
    ['Rotate the API keys for the bot', 'credentials'], ['Send an email to all customers about the launch', 'outreach'],
    ['Deploy the new version to production', 'deploy'], ['Push the branch', 'deploy'],
  ]) assert.equal(guardCategory(text), category, text);
  for (const text of ['Fix the delete button on the settings page', 'Add payment form validation tests', 'Show a clearer error message to users',
    'Create design tokens for buttons', 'Do not delete the database; refactor the loader', 'Write the release notes', 'Speed up the build by caching node modules'])
    assert.equal(guardCategory(text), null, text);
  const previous = process.env.ORBIT_LANG;
  process.env.ORBIT_LANG = 'ru';
  try {
    // "pay for hosting", "delete the production database"
    assert.equal(guardCategory('\u043e\u043f\u043b\u0430\u0442\u0438\u0442\u044c \u0445\u043e\u0441\u0442\u0438\u043d\u0433'), 'money');
    assert.equal(guardCategory('\u0443\u0434\u0430\u043b\u0438\u0442\u044c \u043f\u0440\u043e\u0434\u043e\u0432\u0443\u044e \u0431\u0430\u0437\u0443'), 'deletion');
    // "fix the delete button" stays runnable
    assert.equal(guardCategory('\u043f\u043e\u0447\u0438\u043d\u0438\u0442\u044c \u043a\u043d\u043e\u043f\u043a\u0443 \u0443\u0434\u0430\u043b\u0435\u043d\u0438\u044f'), null);
  } finally { process.env.ORBIT_LANG = previous; }
});

test('night window crosses midnight, keys a night by its start date and survives invalid zones', () => {
  const policy = normalizeNight({ from: '23:00', to: '07:00', tz: 'UTC' }, {});
  assert.deepEqual(nightWindow(at(22, 59), policy), { inside: false, key: '2026-12-22', tz: 'UTC' });
  assert.deepEqual(nightWindow(at(23, 0), policy), { inside: true, key: '2026-12-23', tz: 'UTC' });
  assert.deepEqual(nightWindow(at(3, 0, 24), policy), { inside: true, key: '2026-12-23', tz: 'UTC' });
  assert.deepEqual(nightWindow(at(7, 0, 24), policy), { inside: false, key: '2026-12-23', tz: 'UTC' });
  const day = normalizeNight({ from: '01:00', to: '05:00', tz: 'Asia/Tokyo' }, {});
  // 17:00 UTC is 02:00 in Tokyo on the next day.
  assert.deepEqual(nightWindow(at(17, 0), day), { inside: true, key: '2026-12-24', tz: 'Asia/Tokyo' });
  assert.equal(normalizeNight({ tz: 'Nowhere/City' }, { ORBIT_TZ: 'Europe/Berlin' }).tz, 'Europe/Berlin');
  assert.equal(normalizeNight({}, {}).tz, 'UTC');
});

test('report intake: structured follow-ups first, headings second, two per report, de-duplicated', () => {
  const report = [
    'Implemented the parser.',
    '',
    '**Not done:**',
    '- Add retries to the webhook client',
    '- none',
    '',
    '## Next steps',
    '1. Write an end-to-end test for signup',
    '',
    'ORBIT_FOLLOWUP {"title":"Cache the exchange rates locally","brief":"Rates are fetched on every request","kind":"next"}',
    'ORBIT_EVIDENCE {}',
  ].join('\n');
  assert.deepEqual(parseReport(report).map(x => x.kind), ['not_done', 'next']);
  assert.equal(followups(report)[0].text, 'Cache the exchange rates locally');
  assert.deepEqual(reportSignals(report).map(x => x.text), ['Cache the exchange rates locally', 'Add retries to the webhook client']);
  assert.equal(similarity(fingerprint('Add retries to the webhook client'), fingerprint('webhook client: add retries')), 1);
  assert.deepEqual(parseReport('Next step: nothing'), []);
});

test('backlog intake: proposals are not runnable, duplicates raise seen, caps and owner-only acceptance hold', () => {
  let clock = at(12);
  const store = createBacklog({}, { save() {}, now: () => clock });
  const visible = key => key === 'app';
  const first = store.ingest({ kind: 'report', project: 'app', title: 'Add retries to the webhook client', ref: 'task:1' }, visible);
  assert.equal(first.status, 'proposed');
  assert.equal(store.ingest({ kind: 'report', project: 'app', title: 'webhook client: add retries', ref: 'task:2' }, visible).status, 'duplicate');
  assert.equal(store.list(visible).items[0].seen, 2);
  assert.equal(store.candidates(visible).length, 0);
  assert.equal(store.ingest({ kind: 'report', project: 'hidden', title: 'Something secret here' }, visible).status, 'hidden');
  const guarded = store.ingest({ kind: 'report', project: 'app', title: 'Drop the users table in production' }, visible);
  assert.equal(guarded.status, 'owner');
  assert.throws(() => store.update({ id: first.id, triage: 'accepted' }, visible), /Only the owner/);
  assert.throws(() => store.update({ id: guarded.id, triage: 'accepted' }, visible, { owner: true }), /needs the owner/);
  store.update({ id: guarded.id, status: 'cancelled' }, visible);
  store.update({ id: first.id, triage: 'accepted', impact: 2 }, visible, { owner: true });
  assert.deepEqual(store.candidates(visible).map(x => x.id), [first.id]);
  for (const title of ['Rotate log files weekly', 'Cache avatar thumbnails', 'Document the CLI flags', 'Redraw toolbar icons', 'Subset web fonts', 'Tune chart colors'])
    store.ingest({ kind: 'report', project: 'app', title }, visible);
  assert.equal(store.list(visible, { triage: 'proposed' }).total, 3, 'five new rows per project per day');
  assert.throws(() => store.add({ project: 'app', title: 'Wire money', brief: 'Transfer funds to the supplier', impact: 1 }, visible), /stay local \(money\)/);
  clock += 8 * 86_400_000;
  store.prune();
  assert.equal(store.list(visible, { triage: 'proposed', status: 'todo' }).total, 0, 'proposals expire after a week');
  assert.ok(store.activity(visible).some(x => x.kind === 'expired'));
  assert.equal(store.activity(() => false).filter(x => x.project).length, 0, 'activity is filtered on read');
});

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
function fixture(t) {
  const parent = mkdtempSync(join(tmpdir(), 'orbit-universal-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const dir = join(parent, 'repo');
  mkdirSync(dir);
  git(dir, 'init', '-b', 'review');
  git(dir, 'config', 'user.email', 'test@example.invalid');
  git(dir, 'config', 'user.name', 'Test');
  writeFileSync(join(dir, 'example.txt'), 'original');
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'Initial');
  return dir;
}
function harness(dir, { config = {}, verdict = null, agent = 'agy' } = {}) {
  let clock = at(0);
  const state = { onboarding: { step: 'done' }, jobs: {} };
  const launches = [], cards = [], digests = [], alerts = [];
  const bus = createOrchestra({ state, dir: join(dir, '..'), owner: 25, now: () => clock, save() {}, agents: () => [agent], projects: () => ['app', 'other'],
    getProjectDir: () => dir, notifyApproval: async row => { cards.push(row); return { message_id: cards.length }; }, sessions: () => [],
    notifyAutonomy: async rows => { alerts.push(rows.map(x => x.id)); return true; }, notifyDigest: async d => { digests.push(d); return true; },
    autonomyConfig: { intake: { reports: true }, ...config }, usage: verdict ? { mode: 'advise', forecast: () => ({ f: { known: true, verdict } }), classify: () => 'code', line: () => 'usage 40%' } : null,
    memory: { context: () => '', tool: () => ({ items: [] }), finish() {} },
    scheduler: { list: () => [], tick() {}, observe() {} }, leaderIdle: () => false,
    async submit(dest, text, meta) {
      launches.push({ dest, text, meta });
      const task = { id: launches.length, projectKey: dest.project, agentId: dest.agent, workdir: dir, orchestra: meta };
      if (meta.backlogRun) Object.assign(meta, { backlogBase: await readHead(dir), backlogBranch: 'review' });
      state.jobs[task.id] = { active: task };
      return { queued: false, taskId: task.id };
    } });
  bus.configure({ chatId: 25, threadId: 0, agent });
  const leader = () => ({ leader: true, generation: state.orchestra.generation });
  return { bus, state, launches, cards, digests, alerts, leader, get clock() { return clock; }, set(ms) { clock = ms; }, advance(ms) { clock += ms; } };
}
const evidence = x => 'Work summary\nORBIT_EVIDENCE ' + JSON.stringify(x);

test('night schedule: claims only inside the window, holds cards overnight, one morning digest with per-row decisions', async t => {
  const dir = fixture(t);
  const h = harness(dir, { config: { night: { from: '01:00', to: '06:00', tz: 'UTC', maxRuns: 2 } } });
  await assert.rejects(h.bus.tool({ ...h.leader(), automatic: true, heartbeat: true }, { action: 'goal', project: 'app', type: 'velocity' }), /heartbeat planner/);
  const direct = { ...h.leader() };
  const goal = await h.bus.tool(direct, { action: 'goal', project: 'app', type: 'velocity', target: 2, weight: 2 });
  assert.equal(goal.metric, 'accepted changes per week');
  const item = await h.bus.tool(direct, { action: 'backlog_add', project: 'app', title: 'Speed up the test suite', brief: 'Cache fixtures locally', impact: 1, effort: 'S' });
  h.bus.autonomy.setSchedule('night');
  h.bus.autonomy.toggle(true);
  await h.bus.tick([]);
  assert.equal(h.launches.length, 0, 'nothing starts before the window');
  h.set(at(1, 10));
  await h.bus.tick([]);
  assert.equal(h.launches.length, 1);
  assert.match(h.launches[0].text, /ORBIT_FOLLOWUP/);
  const journal = await h.bus.tool(direct, { action: 'journal' });
  assert.match(journal.entries[0].metric, /accepted changes per week/);
  assert.match(journal.entries[0].why, /score/);
  writeFileSync(join(dir, 'example.txt'), 'faster');
  git(dir, 'commit', '-am', 'Faster tests');
  const commit = await readHead(dir);
  await h.bus.finish(h.state.jobs[1].active, 'executor-1', evidence({ commit }) + '\nORBIT_FOLLOWUP {"title":"Parallelize the slow integration tests","kind":"next"}', true);
  delete h.state.jobs[1];
  h.advance(30 * minute);
  await h.bus.tick([]);
  assert.equal(h.cards.length, 0, 'no review card at night');
  assert.equal((await h.bus.tool(direct, { action: 'backlog_list', triage: 'proposed' })).total, 1, 'the follow-up became a proposal');
  h.set(at(6, 5));
  await h.bus.tick([]);
  assert.equal(h.cards.length, 1, 'one morning digest');
  const card = h.cards[0];
  assert.equal(card.kind, 'review_batch');
  assert.equal(card.digest.key, '2026-12-23');
  assert.equal(card.digest.ready.length, 1);
  assert.match(card.digest.ready[0].stat, /1 file changed/);
  assert.equal(card.digest.proposals, 1);
  assert.match(digestLines(card.digest).join('\n'), /Ready to accept/);
  h.advance(10 * minute);
  await h.bus.tick([]);
  assert.equal(h.cards.length + h.digests.length, 1, 'never a second digest for the same night');
  const { record } = await h.bus.approvals.decideRow(card.id, 0, true, 25);
  assert.equal(record.status, 'approved');
  assert.equal((await h.bus.tool(direct, { action: 'backlog_list', status: 'done' })).items[0].id, item.id);
  const log = h.bus.autonomy.log({ limit: 30 }).map(x => x.kind);
  for (const kind of ['selected', 'ready', 'intake', 'digest', 'accepted']) assert.ok(log.includes(kind), kind);
  assert.match(logLines(h.bus.autonomy.log({})).join('\n'), /why/);
  assert.match(statusLines(h.bus.autonomy.summary()).join('\n'), /schedule: night/);
});

test('quiet morning sends nothing; guarded, weightless and over-budget items never start', async t => {
  const dir = fixture(t);
  const h = harness(dir, { config: { night: { from: '01:00', to: '06:00', tz: 'UTC', maxRuns: 1 }, goals: { projects: { other: { type: 'growth', weight: 0 } } } }, verdict: 'no', agent: 'claude' });
  const direct = h.leader();
  h.bus.autonomy.setSchedule('night');
  h.bus.autonomy.toggle(true);
  await h.bus.tool(direct, { action: 'backlog_add', project: 'other', title: 'Grow the waitlist page', brief: 'Improve copy locally', impact: 10 });
  await h.bus.tool(direct, { action: 'backlog_add', project: 'app', title: 'Refactor the settings form', brief: 'Local refactor', impact: 2 });
  h.set(at(1, 10));
  await h.bus.tick([]);
  h.advance(3 * minute);
  await h.bus.tick([]);
  assert.equal(h.launches.length, 0);
  const reasons = h.bus.autonomy.log({}).filter(x => x.kind === 'skipped').map(x => x.why);
  assert.ok(reasons.some(x => /weight is 0/.test(x)));
  assert.ok(reasons.some(x => /subscription window has no room/.test(x)));
  assert.equal(reasons.length, 2, 'a skip reason is logged once, not every tick');
  h.set(at(6, 30));
  await h.bus.tick([]);
  assert.equal(h.cards.length + h.digests.length, 0, 'nothing to accept or decide');
  assert.ok(h.bus.autonomy.log({}).some(x => x.kind === 'digest' && /nothing/.test(x.text)));
});

test('subscription forecast "no" skips the night run; a mismatch is retried once on the same item', async t => {
  const dir = fixture(t);
  const h = harness(dir, { config: { night: { from: '01:00', to: '06:00', tz: 'UTC' } } });
  const direct = h.leader();
  const item = await h.bus.tool(direct, { action: 'backlog_add', project: 'app', title: 'Tidy the config loader', brief: 'Local refactor', impact: 3 });
  h.bus.autonomy.setSchedule('night');
  h.bus.autonomy.toggle(true);
  h.set(at(1, 10));
  await h.bus.tick([]);
  assert.equal(h.launches.length, 1);
  await h.bus.finish(h.state.jobs[1].active, 'executor-1', evidence({ commit: 'a'.repeat(40) }), true);
  delete h.state.jobs[1];
  let row = (await h.bus.tool(direct, { action: 'backlog_list' })).items.find(x => x.id === item.id);
  assert.equal(row.status, 'todo');
  assert.equal(row.retries, 1);
  h.advance(3 * minute);
  await h.bus.tick([]);
  assert.equal(h.launches.length, 2);
  assert.match(h.launches[1].text, /could not be verified/);
  await h.bus.finish(h.state.jobs[2].active, 'executor-1', evidence({ commit: 'b'.repeat(40) }), true);
  delete h.state.jobs[2];
  row = (await h.bus.tool(direct, { action: 'backlog_list' })).items.find(x => x.id === item.id);
  assert.equal(row.status, 'blocked', 'no second retry');
  h.set(at(6, 30));
  await h.bus.tick([]);
  assert.equal(h.digests.length, 1, 'a decision-only digest is a plain message');
  assert.equal(h.digests[0].blocked[0].reason, 'mismatch');
});

test('a guarded item is moved to the owner at claim time; delegated reports feed proposals only for visible projects', async t => {
  const dir = fixture(t);
  const h = harness(dir);
  const direct = h.leader();
  const item = await h.bus.tool(direct, { action: 'backlog_add', project: 'app', title: 'Clean up old fixtures', brief: 'Local cleanup', impact: 1 });
  // Text edited behind the store's back (e.g. an older state) is re-checked before any run.
  h.state.orchestra.autonomy.items[0].brief = 'Then pay the hosting invoice';
  h.bus.autonomy.toggle(true);
  await h.bus.tick([]);
  assert.equal(h.launches.length, 0);
  const row = (await h.bus.tool(direct, { action: 'backlog_list' })).items.find(x => x.id === item.id);
  assert.equal(row.triage, 'owner');
  assert.equal(row.guard, 'money');
  const task = { id: 77, projectKey: 'app', agentId: 'agy', workdir: dir, orchestra: { replyTo: 'orchestrator', generation: h.state.orchestra.generation, chain: ['orchestrator'] } };
  await h.bus.finish(task, 'worker-1', 'Done.\n\nNot done:\n- Add pagination to the export endpoint\n', true);
  assert.equal((await h.bus.tool(direct, { action: 'backlog_list', triage: 'proposed' })).items[0].title, 'Add pagination to the export endpoint');
  assert.ok(h.bus.autonomy.projectCard('app').counts.proposed >= 1);
  assert.equal(h.bus.autonomy.projectCard('secret'), null);
});

test('a full digest is clamped by whole lines and escapes HTML', () => {
  const row = i => ({ project: `p${i}`, title: `<b>Title</b> ${'x'.repeat(150)}`, result: 'y'.repeat(200), stat: '3 files changed', reason: 'mismatch', guard: 'money' });
  const rows = [0, 1, 2, 3, 4].map(row);
  const d = { key: '2026-12-23', runs: 6, done: rows, ready: rows, owner: rows, blocked: rows, held: 2, waiting: 3, proposals: 7, usage: 'u'.repeat(400), counts: { done: 9 } };
  const all = digestLines(d);
  assert.ok(!all.join('\n').includes('<b>Title'));
  const clamped = clampLines(all, 1500);
  assert.ok(clamped.join('\n').length <= 1502);
  assert.equal(clamped.at(-1), '\u2026');
  assert.ok(clamped.every(line => all.includes(line) || line === '\u2026'));
});

test('review fixes: DST fall-back keeps one key per night; an empty window falls back to the defaults', () => {
  const berlin = normalizeNight({ from: '23:00', to: '08:00', tz: 'Europe/Berlin' }, {});
  const key = ms => nightWindow(ms, berlin).key;
  assert.equal(key(Date.UTC(2026, 9, 24, 22, 30)), '2026-10-24');
  assert.equal(key(Date.UTC(2026, 9, 25, 1, 30)), '2026-10-24');
  assert.equal(key(Date.UTC(2026, 9, 25, 22, 30)), '2026-10-25');
  const empty = normalizeNight({ from: '8:00', to: '08:00' }, {});
  assert.deepEqual([empty.from, empty.to], ['23:00', '08:00']);
  assert.ok(readInstallConfig('/x', { read: () => JSON.stringify({ night: { from: '08:00', to: '8:00' } }) }).issues.some(x => /differ/.test(x)));
});

test('review fixes: the planner cannot launder a proposal, an accepted proposal runs, a partial goal keeps its type', async t => {
  const dir = fixture(t);
  const h = harness(dir);
  const direct = h.leader();
  await h.bus.tool(direct, { action: 'goal', project: 'app', type: 'revenue', target: 100 });
  const goal = await h.bus.tool(direct, { action: 'goal', project: 'app', weight: 4 });
  assert.deepEqual([goal.type, goal.target, goal.weight], ['revenue', 100, 4]);
  h.bus.autonomy.toggle(true);
  const task = { id: 70, projectKey: 'app', agentId: 'agy', workdir: dir, orchestra: { replyTo: 'orchestrator', generation: h.state.orchestra.generation, chain: ['orchestrator'] } };
  await h.bus.finish(task, 'worker-1', 'Done.\nNext step: Add pagination to the export endpoint', true);
  const [proposal] = (await h.bus.tool(direct, { action: 'backlog_list', triage: 'proposed' })).items;
  h.state.orchestra.autonomy.planId = 'plan-1';
  const planner = { ...direct, automatic: true, heartbeat: true, heartbeatId: 'plan-1', planProjects: ['app'] };
  await assert.rejects(h.bus.tool(planner, { action: 'backlog_add', project: 'app', title: 'Add pagination to the export endpoint', brief: 'pagination export endpoint', impact: 5 }), /only the owner/);
  assert.equal((await h.bus.tool(planner, { action: 'backlog_list' })).total, 0, 'the planner sees no proposal text');
  assert.doesNotMatch(h.bus.context({ agentId: 'agy', projectKey: '_root', orchestra: { leader: true, heartbeat: true, generation: h.state.orchestra.generation } }, 'Heartbeat'), /pagination/);
  h.bus.autonomy.accept(proposal.id);
  await h.bus.tick([]);
  // The first launch is the delegated result going back to the leader.
  assert.equal(h.launches.filter(x => x.meta.backlogId === proposal.id).length, 1, 'an accepted proposal with impact 0 still runs under the default schedule');
});

test('project card (track A) shows the autonomy goal, backlog counts and the next item (autonomy.projectCard)', async t => {
  const dir = fixture(t);
  const h = harness(dir);
  const direct = { ...h.leader() };
  assert.equal(h.bus.cards.view('app').lines.some(l => l.key === 'backlog'), false, 'nothing to show yet');
  await h.bus.tool(direct, { action: 'goal', project: 'app', type: 'velocity', target: 2, weight: 2 });
  await h.bus.tool(direct, { action: 'backlog_add', project: 'app', title: 'Speed up the test suite', brief: 'Cache fixtures locally', impact: 1, effort: 'S' });
  const line = h.bus.cards.view('app').lines.find(l => l.key === 'backlog');
  assert.ok(line, 'backlog line on the card');
  assert.match(line.text, /^Backlog: goal accepted changes per week ↑2 \/ 7d · 1 to do · next «Speed up the test suite»$/);
  assert.match(h.bus.cards.provider().get('app').goals[0], /^goal accepted changes per week/);
  assert.equal(h.bus.cards.view('other').lines.some(l => l.key === 'backlog'), false);
});
