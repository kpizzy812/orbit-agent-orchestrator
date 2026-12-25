import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOrchestra } from '../src/orchestra/orchestra.mjs';
import { headTail, isServiceMessage, pickAnswer } from '../src/orchestra/reports.mjs';
import { defaultMaxHeavy, looksHeavy } from '../src/orchestra/heavy.mjs';

process.env.ORBIT_LANG = 'en';

function fixture({ maxHeavy = () => 2, failLeader = 0, hostSlots } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'orch-rel-'));
  const state = { onboarding: { step: 'done' } };
  const clock = { at: 1_000_000 };
  const sent = [];
  let leaderFailures = failLeader;
  const bus = createOrchestra({ state, dir, owner: 42, save() {}, now: () => clock.at, maxHeavy, hostSlots, agents: () => ['agy'], projects: () => ['app'],
    sessions: () => [], memory: { context: () => '', finish() {} },
    scheduler: { list: () => [], observe() {}, tick: async () => {}, schedule: () => ({ id: 'x' }), cancel() {} },
    notifyApproval: async () => ({ message_id: 9 }),
    submit: (dest, text, meta) => {
      if (dest.id === 'orchestrator' && leaderFailures > 0) { leaderFailures--; throw new Error('leader busy'); }
      sent.push({ dest, text, meta });
      return { queued: true };
    } });
  bus.configure({ chatId: -100, threadId: 7, agent: 'agy' });
  const leader = extra => ({ generation: state.orchestra.generation, leader: true, ...extra });
  const delegate = (text, extra = {}) => bus.tool(leader(), { action: 'delegate', project: 'app', agent: 'agy', text, ...extra });
  const taskOf = (meta, id) => ({ id, projectKey: 'app', agentId: 'agy', orchestra: { ...meta, replyTo: 'orchestrator', generation: state.orchestra.generation } });
  const finish = (sentItem, id, answer, extra) => bus.finish(taskOf(sentItem.meta, id), `c${id}`, answer, true, undefined, extra);
  const toLeader = () => sent.filter(x => x.dest.id === 'orchestrator');
  return { dir, state, clock, sent, bus, delegate, finish, toLeader, close: () => rmSync(dir, { recursive: true, force: true }) };
}

test('a result of a task that finished instantly still reaches the leader; the watch is closed', async () => {
  const f = fixture();
  const out = await f.delegate('run the unit tests');
  assert.match(out.watch.id, /^[0-9a-f]{8}$/);
  assert.ok(f.state.orchestra.watch[out.watch.id]);
  await f.finish(f.sent[0], 1, 'All 12 tests passed');
  assert.equal(f.toLeader().length, 1);
  assert.match(f.toLeader()[0].text, /Result \(CLI finished\): All 12 tests passed/);
  assert.deepEqual(f.state.orchestra.outbox, []);
  assert.deepEqual(f.state.orchestra.watch, {});
  f.close();
});

test('a result that could not be delivered stays in the outbox, is retried with backoff and delivered once', async () => {
  const f = fixture({ failLeader: 2 });
  await f.delegate('run the unit tests');
  await f.finish(f.sent[0], 1, 'Done: branch x');
  assert.equal(f.toLeader().length, 0);
  assert.equal(f.state.orchestra.outbox.length, 1);
  await f.bus.tick([]); // too early: backoff
  assert.equal(f.toLeader().length, 0);
  f.clock.at += 3 * 60_000;
  await f.bus.tick([]); // second failure
  assert.equal(f.toLeader().length, 0);
  assert.equal(f.state.orchestra.outbox.length, 1);
  f.clock.at += 5 * 60_000;
  await f.bus.tick([]);
  await f.bus.tick([]);
  assert.equal(f.toLeader().length, 1);
  assert.match(f.toLeader()[0].text, /Done: branch x/);
  assert.equal(f.state.orchestra.outbox.length, 0);
  f.close();
});

test('a delegated task that never reports back is flagged to the leader once', async () => {
  const f = fixture();
  await f.delegate('run the unit tests');
  f.clock.at += 4 * 3_600_000;
  await f.bus.tick([]);
  await f.bus.tick([]);
  assert.equal(f.toLeader().length, 1);
  assert.match(f.toLeader()[0].text, /has not reported back/);
  f.close();
});

test('headTail keeps the beginning and the end within the limit', () => {
  const text = 'START-' + 'x'.repeat(9000) + '-END';
  const cut = headTail(text, 500);
  assert.ok(cut.length <= 500);
  assert.ok(cut.startsWith('START-') && cut.endsWith('-END'));
  assert.equal(headTail('short', 500), 'short');
});

test('a long report is saved whole; the notification has head + tail and a reportId; pages read it back', async () => {
  const f = fixture();
  await f.delegate('review the repo');
  const body = 'HEAD-LINE\n' + 'details line\n'.repeat(900) + 'FINAL VERDICT: ship it';
  await f.finish(f.sent[0], 2, body);
  const msg = f.toLeader()[0].text;
  assert.ok(msg.length < 3700, String(msg.length));
  assert.match(msg, /HEAD-LINE/);
  assert.match(msg, /FINAL VERDICT: ship it/);
  const id = /full report: (r-[\w-]+)/.exec(msg)?.[1];
  assert.ok(id, msg.slice(-200));
  let page = await f.bus.tool({ generation: f.state.orchestra.generation, leader: true }, { action: 'report', id });
  assert.ok(page.pages >= 4);
  let all = page.text;
  for (let n = 2; n <= page.pages; n++) all += (await f.bus.tool({ generation: f.state.orchestra.generation, leader: true }, { action: 'report', id, page: n })).text;
  assert.equal(all, body);
  await assert.rejects(f.bus.tool({ generation: f.state.orchestra.generation, leader: true }, { action: 'report', id: '../etc/passwd' }), /Unknown report/);
  f.close();
});

test('a service final message pulls in the earlier substantive summary', async () => {
  assert.equal(isServiceMessage('Commit done.'), true);
  assert.equal(isServiceMessage('x'.repeat(300)), false);
  const summary = '## Result\n- fixed the parser\n- 40 tests pass\n' + 'details '.repeat(80);
  assert.match(pickAnswer('Commit done.', summary + '\n\nCommit done.'), /fixed the parser[\s\S]*Commit done\.$/);
  assert.equal(pickAnswer('Commit done.', 'Commit done.'), 'Commit done.');
  const f = fixture();
  await f.delegate('fix the parser');
  await f.finish(f.sent[0], 3, 'Commit done.', { streamed: summary + '\n\nCommit done.' });
  assert.match(f.toLeader()[0].text, /40 tests pass/);
  f.close();
});

test('heavy classification: explicit flag wins, otherwise the text decides', () => {
  for (const text of ['run playwright e2e tests', 'render the scene in Blender', 'headless chromium screenshot', 'docker build the image']) assert.equal(looksHeavy(text), true, text);
  for (const text of ['fix the typo in README', 'run the unit tests', 'summarize the diff']) assert.equal(looksHeavy(text), false, text);
  assert.equal(defaultMaxHeavy({}, 16), 4);
  assert.equal(defaultMaxHeavy({}, 2), 1);
  assert.equal(defaultMaxHeavy({ ORBIT_MAX_HEAVY: '3' }, 2), 3);
});

test('heavy tasks beyond MAX_HEAVY queue and start by themselves when a slot frees; light tasks are not held', async () => {
  const f = fixture({ maxHeavy: () => 1 });
  const first = await f.delegate('run the playwright suite');
  assert.equal(first.heavy, true);
  const second = await f.delegate('render the video with blender');
  assert.deepEqual([second.queued, second.reason, second.position], [true, 'host_load', 1]);
  const light = await f.delegate('fix a typo');
  assert.equal(light.heavy, undefined);
  assert.equal(f.sent.length, 2); // first heavy + light; the second heavy waits
  const forced = await f.delegate('summarize notes', { heavy: true });
  assert.equal(forced.queued, true);
  assert.equal(f.state.orchestra.heavyQueue.length, 2);
  await f.finish(f.sent[0], 4, 'first heavy done');
  await f.bus.tick([]);
  const started = f.sent.filter(x => x.dest.id !== 'orchestrator').map(x => x.text);
  assert.deepEqual(started, ['run the playwright suite', 'fix a typo', 'render the video with blender']);
  assert.equal(f.state.orchestra.heavyQueue.length, 1); // the forced one still waits for the slot
  const overridden = await f.delegate('open chromium and check', { heavy: false });
  assert.equal(overridden.reason, undefined);
  assert.ok(f.sent.some(x => x.text === 'open chromium and check'), 'explicit heavy:false is a light task and starts at once');
  f.close();
});

test('a full master does not hold back a task a host has room for; a task bound to the master waits', async () => {
  const hosts = { busyNow: 0, room: 0 };
  const f = fixture({ maxHeavy: () => 1, hostSlots: { busy: () => hosts.busyNow, free: (dest, meta, text) => String(text).includes('here only') ? 0 : hosts.room } });
  await f.delegate('render one');
  const stays = await f.delegate('render here only');
  assert.equal(stays.queued, true, 'no slot anywhere');
  const movable = await f.delegate('render two');
  assert.equal(movable.queued, true);
  hosts.room = 1;
  await f.bus.tick([]);
  assert.deepEqual(f.sent.map(x => x.text), ['render one', 'render two'], 'the later task goes to the host, the bound one keeps waiting');
  assert.equal(f.state.orchestra.heavyQueue.length, 1);
  // It now runs there, so this server has only its first task; the bound one still waits for that slot.
  hosts.busyNow = 1; hosts.room = 0;
  await f.bus.tick([]);
  assert.equal(f.sent.length, 2);
  await f.finish(f.sent[0], 1, 'done');
  await f.bus.tick([]);
  assert.ok(f.sent.some(x => x.text === 'render here only'));
  f.close();
});
