import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
process.env.ORBIT_LANG = 'en';
const { createWorkMarks, inDefaultBranch, verdictOf } = await import('../src/orchestra/work-marks.mjs');
const { outcomeLine, resolveOutcomes } = await import('../src/bot/usage-outcome.mjs');
const { groupWorks } = await import('../src/bot/usage-profiles.mjs');
const { createOrchestra } = await import('../src/orchestra/orchestra.mjs');
const A = 'a'.repeat(40), B = 'b'.repeat(40);

function setup() {
  const h = { s: {}, at: 1_000_000_000, main: new Set(), marks: [] };
  h.works = createWorkMarks({ s: h.s, now: () => h.at, save() {}, mark: (...m) => h.marks.push(m) > 0, merged: async (p, c) => h.main.has(c) });
  h.tick = async () => { h.at += 6 * 60_000; await h.works.tick(); };
  return h;
}

test('a merged commit accepts the run that reported it, once', async () => {
  const h = setup();
  await h.works.finished({ task: 1, session: 's1', project: 'app', commit: A });
  await h.tick();
  assert.deepEqual(h.marks, []);
  h.main.add(A);
  await h.tick(); await h.tick();
  assert.deepEqual(h.marks, [['1', 'accepted', 'merge']]);
});

test('nothing is guessed: a commit already in main, the same commit from two sessions, a rework that was merged later', async () => {
  const h = setup();
  h.main.add(B);
  await h.works.finished({ task: 1, session: 's1', project: 'app', commit: B });
  await h.works.finished({ task: 2, session: 's2', project: 'app', commit: A });
  await h.works.finished({ task: 3, session: 's3', project: 'app', commit: A });
  h.main.add(A);
  await h.tick();
  assert.deepEqual(h.marks, []);
  const other = setup();
  await other.works.finished({ task: 4, session: 's4', project: 'app', commit: A });
  other.works.judged('s4', 'rework');
  other.main.add(A);
  await other.tick();
  assert.deepEqual(other.marks, []);
});

test("the owner's verdict needs the session's own topic or a reply to the message about one report", async () => {
  const h = setup();
  await h.works.finished({ task: 1, session: 's1', project: 'app', deliveryId: 'd1' });
  await h.works.finished({ task: 2, session: 's2', project: 'app', deliveryId: 'd2' });
  h.works.told('d1', 'The **map** is ready, have a look.');
  h.works.told('d2', 'The login screen works again.');
  const word = (text, more = {}) => ({ at: h.at + 1, text, ...more });
  assert.equal(h.works.ownerSaid(word('good'), { leader: true }), false, 'no reply, no link');
  assert.equal(h.works.ownerSaid(word('good', { replyTo: 9, replyText: 'Something else entirely here' }), { leader: true }), false);
  assert.equal(h.works.ownerSaid(word('good, but darker', { replyTo: 9, replyText: 'The map is ready, have a look.' }), { leader: true }), false);
  assert.equal(h.works.ownerSaid(word('good', { replyTo: 9, replyText: 'The map is ready, have a look.' }), { leader: true }), true);
  assert.equal(h.works.ownerSaid(word('redo it: too dark'), { session: 's2' }), true);
  assert.equal(h.works.ownerSaid(word('good'), { session: 'unknown' }), false);
  assert.deepEqual(h.marks, [['1', 'accepted', 'owner'], ['2', 'rework', 'owner']]);
});

test('verdicts are short and plain in both languages', () => {
  for (const x of ['good', 'Looks good!', '\u043d\u043e\u0440\u043c', '\u0412\u0441\u0451 \u043e\u0442\u043b\u0438\u0447\u043d\u043e']) assert.equal(verdictOf(x), 'accepted', x);
  for (const x of ['redo the header', '\u043f\u0435\u0440\u0435\u0434\u0435\u043b\u0430\u0439, \u0442\u0435\u043c\u043d\u043e']) assert.equal(verdictOf(x), 'rework', x);
  for (const x of ['ok', 'good?', 'good, now the next one', '\u043d\u043e\u0440\u043c, \u043d\u043e \u0442\u0435\u043c\u043d\u043e', '']) assert.equal(verdictOf(x), null, x);
});

test('a task mark names one run of a session; a later mark on the session wins', () => {
  const run = (work, at, task) => ({ v: 1, kind: 'run', at, start: at - 10, agent: 'claude', ok: true, project: 'app', session: 's', work, task, type: 'bug', model: 'opus', tok: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 }, usd: 1, models: { opus: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0, usd: 1 } } });
  const runs = [run('w1', 1000, '1'), run('w2', 2000, '2')];
  const result = marks => Object.fromEntries(resolveOutcomes(groupWorks([...runs, ...marks]), [...runs, ...marks]));
  const merge = outcomeLine({ task: '1', outcome: 'accepted', by: 'merge', at: 3000 });
  assert.deepEqual(result([merge]), { w1: 'accepted' });
  assert.deepEqual(result([merge, outcomeLine({ session: 's', outcome: 'discarded', by: 'orchestrator', at: 4000 })]), { w1: 'discarded', w2: 'discarded' });
});

test('wired: the report carries a ready call, the topic verdict and the evening line follow from it', async () => {
  const state = { onboarding: { step: 'done' }, jobs: {} }, marks = [], tasks = [], digests = [], clock = { at: Date.UTC(2027, 0, 1, 12) };
  const bus = createOrchestra({ state, owner: 42, now: () => clock.at, save() {}, agents: () => ['claude'], projects: () => ['app'], sessions: () => [], memory: { context: () => '', tool: () => ({ items: [] }), finish() {} },
    scheduler: { schedule: r => r, list: () => [], cancel() {}, tick() {}, observe() {} }, notifyApproval: async () => ({ message_id: 1 }), notifyDigest: async d => digests.push(d.day) > 0,
    async submit(dest, text, meta) { tasks.push({ text, meta }); return { taskId: tasks.length }; },
    usage: { mode: 'off', line: () => '', markSession: () => true, markTask: (...m) => marks.push(m) > 0 } });
  bus.configure({ chatId: 42, threadId: 0, agent: 'claude' });
  const meta = { generation: state.orchestra.generation, mandate: state.orchestra.mandate, replyTo: 'orchestrator' };
  const report = (id, session, text, ok = true) => bus.finish({ id, projectKey: 'app', agentId: 'claude', prompt: 'x', orchestra: { ...meta } }, session, text, ok, ok ? 'done' : 'failed');
  await report(7, 's7', 'The map is ready for a look.');
  assert.match(tasks[0].text, /orchestra_usage \{"op":"mark","session":"s7","outcome":"accepted"\}/);
  await report(8, 's8', 'The importer stopped on the second file.', false);
  assert.doesNotMatch(tasks[1].text, /orchestra_usage/);
  await bus.finish({ id: 9, projectKey: '_root', agentId: 'claude', prompt: 'x', orchestra: { ...tasks[0].meta } }, 'lead', 'The map is ready, have a look.', true, 'done');
  bus.ownerMessage({ chatId: 42, threadId: 5, projectKey: 'app', convId: 's7' }, { prompt: 'good', displayTitle: 'good', userMsgId: 3, ownerWords: [{ id: 3, at: clock.at + 1, text: 'good', via: 'text' }] });
  assert.deepEqual(marks, [['7', 'accepted', 'owner']]);
  clock.at = Date.UTC(2027, 0, 1, 18, 1);
  await bus.tick([]);
  assert.deepEqual(digests, ['The day in short.\nNot finished or broke: app: The importer stopped on the second file.']);
});

test('a real repository: on a branch, merged, unknown', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wm-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: dir, encoding: 'utf8', stdio: 'pipe' }).trim();
  const run = async args => git(...args);
  git('init', '-qb', 'main'); git('commit', '-q', '--allow-empty', '-m', 'start');
  git('checkout', '-qb', 'work'); git('commit', '-q', '--allow-empty', '-m', 'work');
  const commit = git('rev-parse', 'HEAD');
  assert.equal(await inDefaultBranch(run, commit), false);
  git('checkout', '-q', 'main'); git('merge', '-q', '--no-ff', '-m', 'merge', 'work'); git('branch', '-D', 'work');
  assert.equal(await inDefaultBranch(run, commit), true, 'also after the branch is gone');
  assert.equal(await inDefaultBranch(run, A), null);
  assert.equal(await inDefaultBranch(run, '--all'), null);
});
