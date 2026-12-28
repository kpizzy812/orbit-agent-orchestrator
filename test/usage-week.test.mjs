import test from 'node:test';
process.env.ORBIT_LANG = 'en';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { appendRecord, buildRecord, classifyTask, createLedger, parseLedger, perRunRecords } from '../src/bot/usage-ledger.mjs';
import { askCodexLimits, codexMark, createCodexMeter } from '../src/bot/usage-codex-live.mjs';
import { backlogOutcomes, outcomeLine, resolveOutcomes } from '../src/bot/usage-outcome.mjs';
import { groupWorks } from '../src/bot/usage-profiles.mjs';
import { codexGroups, MAX_LINES, weekSnapshot, weekText } from '../src/bot/usage-week.mjs';
import { createBacklog } from '../src/orchestra/backlog.mjs';
import { outcomeRows } from '../src/orchestra/outcome.mjs';
import { createOrchestra } from '../src/orchestra/orchestra.mjs';

const MIN = 60_000, H = 60 * MIN, D = 24 * H, NOW = Date.UTC(2026, 11, 28, 6), RESET = NOW + 6 * D;
const tok = (input, output = 0, cacheRead = 0) => ({ input, output, cacheRead, cacheCreation: 0 });
const run = (o) => {
  const t = o.tok || tok(1000, 100), usd = o.usd ?? 0, model = o.model || 'opus';
  return { v: 1, kind: 'run', agent: 'claude', ok: true, project: 'app', session: o.work, type: 'feature', effort: 'high', start: o.at - 10 * MIN, usd, tok: t, model, models: { [model]: { ...t, usd } }, ...o };
};
const codex = (o) => run({ agent: 'codex', model: 'gpt-x', ...o });

// ---- the journal ----------------------------------------------------------------------------------------------------

test('a Codex line keeps the model, tokens and the window, and no made-up price or text', () => {
  const acc = { convId: 'c1', finalText: 'SECRET answer', rateLimit: { unifiedWindows: { seven_day: { utilization: 0.5, resetsAt: 9 } } },
    usage: { input: 900, output: 50, cacheRead: 100, costUsd: 7, models: { 'gpt-6.3-astra': { input: 900, output: 50, cacheRead: 100, costUsd: 7 } } } };
  const cx = { u0: 0.1, t0: 1, r0: 9, u1: 0.12, t1: 2, r1: 9, shared: true };
  const rec = buildRecord({ acc, agent: 'codex', startedAt: NOW - MIN, endedAt: NOW, workId: 'w', project: 'app', title: 'SECRET title', effort: 'high', cx, run: 'r1' });
  assert.equal(rec.model, 'gpt-6.3-astra');
  assert.equal(rec.usd, 0);
  assert.deepEqual(rec.tok, { input: 900, output: 50, cacheRead: 100, cacheCreation: 0 });
  assert.deepEqual(rec.cx, cx);
  assert.equal(rec.win, undefined, 'the proxy answer is not a Claude window');
  assert.equal(rec.sub, undefined);
  assert.doesNotMatch(JSON.stringify(rec), /SECRET/);
  assert.equal(buildRecord({ acc: {}, agent: 'codex', cx }).cx.u1, 0.12, 'a stopped run without totals still has its reading');
});

test('an Antigravity line has only what its CLI reports', () => {
  const rec = buildRecord({ agent: 'agy', acc: { convId: 'a', usage: { input: 13450, output: 25, thinking: 23, cacheRead: 0, total: 13475, costUsd: 0 } } });
  assert.deepEqual(rec.tok, { input: 13450, output: 25, cacheRead: 0, cacheCreation: 0, thinking: 23 });
  assert.equal(rec.model, 'other');
  assert.equal(rec.cx, undefined);
  assert.equal(buildRecord({ agent: 'agy', acc: { usage: null } }), null);
});

test('old lines are read, and the Claude figures never see other agents or marks', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-week-'));
  try {
    const file = path.join(dir, 'ledger.jsonl'), now = Date.now();
    const old = { v: 1, kind: 'run', at: now - H, start: now - 2 * H, agent: 'claude', ok: true, sub: 'main', project: 'app', session: 's', work: 'w', type: 'other', effort: null, model: 'opus', turns: 1,
      tok: tok(10, 5), usd: 1, models: { opus: { ...tok(10, 5), usd: 1 } } };
    appendRecord(file, old);
    appendRecord(file, codex({ work: 'cx', at: now }));
    appendRecord(file, outcomeLine({ session: 's', outcome: 'accepted', by: 'orchestrator', at: now }));
    const ledger = createLedger(file);
    assert.deepEqual(ledger.records(), [old]);
    assert.equal(ledger.all().length, 3);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a fork of a session costs its own turn, not the life of its parent', () => {
  const line = (session, at, usd, output, extra) => run({ session, work: session + at, at, start: at - 4000, usd, tok: tok(0, output), ...extra });
  const parent = line('p', NOW, 30, 200_000, { start: NOW - 3 * H });
  const usds = (list) => perRunRecords(list).map((r) => Math.round(r.usd * 100) / 100);
  assert.deepEqual(usds([parent, line('f', NOW + MIN, 30.5, 200_150, { fork: 'p' })]), [30, 0.5]);
  assert.deepEqual(usds([parent, line('g', NOW + MIN, 30.25, 200_100)]), [30, 0.25], 'a line from before the field: known by its speed');
  assert.deepEqual(usds([line('h', NOW, 33, 250_000)]), [0], 'the parent is not in the file: unknown, not the whole life');
  assert.deepEqual(usds([line('i', NOW, 2, 4000)]), [2], 'an ordinary first run stays as it is');
});

// ---- the window of Codex ----------------------------------------------------------------------------------------------

function fakeCli(reply) {
  return () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.killed = 0;
    child.kill = () => { child.killed++; };
    child.stdin = Object.assign(new EventEmitter(), { write: (text) => { const m = JSON.parse(text); queueMicrotask(() => reply(m, (o) => child.stdout.emit('data', Buffer.from(`${JSON.stringify(o)}\n`)), child)); } });
    fakeCli.last = child;
    return child;
  };
}

test('the window is asked from the CLI by its length, not by its slot; a silent or broken CLI gives null', async () => {
  const limits = { primary: { usedPercent: 66, windowDurationMins: 10080, resetsAt: 1_799_022_050 }, secondary: null };
  const spawn = fakeCli((m, say) => { if (m.id === 1) say({ id: 1, result: {} }); if (m.id === 2) say({ id: 2, result: { rateLimits: limits } }); });
  assert.deepEqual(await askCodexLimits({ bin: 'codex', spawn, now: () => 5 }), { at: 5, week: { used: 0.66, resetsAt: 1_799_022_050_000 } });
  assert.equal(fakeCli.last.killed, 1);
  assert.equal(await askCodexLimits({ bin: 'codex', spawn: fakeCli(() => {}), timeoutMs: 20 }), null);
  assert.equal(await askCodexLimits({ bin: 'codex', spawn: fakeCli((m, say, child) => child.emit('error', new Error('ENOENT'))) }), null);
  assert.equal(await askCodexLimits({ bin: null }), null);
});

test('runs that overlap are marked shared on both sides, a lone one is not', async () => {
  let clock = NOW, used = 0.1;
  const meter = createCodexMeter({ now: () => clock, ask: async () => ({ at: clock, week: { used, resetsAt: RESET } }) });
  meter.begin('a'); await meter.read();
  clock += MIN; used = 0.2; meter.begin('b'); await meter.read();
  clock += MIN; used = 0.3;
  const a = await meter.end('a');
  assert.deepEqual([a.u0, a.u1, a.shared], [0.1, 0.3, true]);
  clock += MIN; used = 0.35;
  assert.equal((await meter.end('b')).shared, true);
  clock += MIN; meter.begin('c'); await meter.read();
  clock += MIN; used = 0.4;
  const c = await meter.end('c');
  assert.deepEqual([c.u0, c.u1, c.shared], [0.35, 0.4, undefined]);
  assert.equal(await meter.end('nobody'), null);
});

test('a reading far from the run is left out instead of being passed off as its own', () => {
  const old = { at: NOW - H, week: { used: 0.1, resetsAt: RESET } };
  assert.deepEqual(codexMark({ before: old, after: null, start: NOW, end: NOW + MIN, shared: false }), {});
});

test('the growth of overlapping runs belongs to the group; a reset in between leaves it unknown', () => {
  const r = RESET / 1000;
  const [both, alone, across] = codexGroups([
    codex({ work: 'a', at: NOW, start: NOW - H, cx: { u0: 0.1, r0: r, u1: 0.2, r1: r, shared: true } }),
    codex({ work: 'b', at: NOW + H, start: NOW - 30 * MIN, cx: { u0: 0.15, r0: r, u1: 0.4, r1: r + 2, shared: true } }),
    codex({ work: 'c', at: NOW + 3 * H, start: NOW + 2 * H, cx: { u0: 0.4, r0: r, u1: 0.45, r1: r } }),
    codex({ work: 'd', at: NOW + 5 * H, start: NOW + 4 * H, cx: { u0: 0.9, r0: r, u1: 0.02, r1: r + 7 * 86_400 } }),
  ]);
  assert.deepEqual([both.runs.length, both.shared, Math.round(both.gain * 100)], [2, true, 30]);
  assert.deepEqual([alone.shared, Math.round(alone.gain * 100)], [false, 5]);
  assert.equal(across.gain, null);
});

// ---- the type of a task -------------------------------------------------------------------------------------------------

test('the type comes from the task text when the title says nothing', () => {
  const text = 'Orchestrator. The shop page crashes on old phones, find the bug and fix it.\nRun the tests before you finish.\nDo not push, report when done.';
  assert.equal(classifyTask('Orchestrator: the shop page', 'app'), 'other');
  assert.equal(classifyTask('Orchestrator: the shop page', 'app', text), 'bug');
  assert.equal(classifyTask('Security audit', 'app', text), 'audit', 'a title that says enough decides');
  assert.equal(classifyTask('', 'app', 'Continue in docs/test/fix.md as agreed'), 'other', 'a path is not a kind of work');
  assert.equal(classifyTask('', 'app', '\u0418\u0441\u043f\u0440\u0430\u0432\u044c \u043e\u0448\u0438\u0431\u043a\u0443 \u0432 \u043a\u043e\u0440\u0437\u0438\u043d\u0435'), 'bug');
});

// ---- what became of a task ------------------------------------------------------------------------------------------------

test('backlog decisions become marks; a lost session or a finish without a review does not', () => {
  const item = (o) => ({ id: 'i', status: 'blocked', run: { id: 'r1' }, ...o });
  const marks = (a, b) => backlogOutcomes([a], [b]).map((x) => `${x.run}:${x.outcome}`);
  assert.deepEqual(marks(item({ status: 'ready' }), item({ status: 'done', review: { status: 'accepted' } })), [], 'a review is kept in the shared field');
  assert.deepEqual(marks(item({ result: { status: 'mismatch' } }), item({ status: 'todo', run: undefined })), ['r1:rework']);
  assert.deepEqual(marks(item({ result: { status: 'missing_run' } }), item({ status: 'todo', run: undefined })), []);
  assert.deepEqual(marks(item({ status: 'running' }), item({ status: 'todo', run: undefined })), []);
  assert.deepEqual(marks(item({}), item({ status: 'cancelled', run: undefined })), ['r1:discarded']);
  assert.deepEqual(marks(item({ status: 'running' }), item({ status: 'done', result: { status: 'no_artifacts' } })), []);
});

test('the backlog reports a refused result once it goes back to the queue', () => {
  const seen = [];
  const store = createBacklog({}, { save() {}, onOutcomes: (m) => seen.push(...m) });
  const all = () => true;
  const { id } = store.add({ project: 'app', title: 'Menu', brief: 'Make the menu shorter', impact: 1 }, all);
  const { run: r } = store.claim(id, all, 'g');
  store.progress(id, r.id, 'blocked', { result: { status: 'mismatch' } });
  assert.deepEqual(seen, []);
  store.retry(id, r.id, ['wrong commit']);
  assert.deepEqual(seen, [{ run: r.id, outcome: 'rework' }]);
});

test('decisions of the owner are read from the backlog rows and beat a mark made here', () => {
  const records = [run({ work: 'w1', at: NOW, session: 's', task: '11' }), run({ work: 'w2', at: NOW + H, session: 's', task: '12' }), run({ work: 'w3', at: NOW, session: 'old' }),
    outcomeLine({ session: 's', at: NOW + 2 * H, outcome: 'accepted', by: 'orchestrator' })];
  const rows = outcomeRows({ autonomy: { items: [
    { id: 'a', project: 'app', run: { taskId: 11, session: 's' }, outcomes: [{ status: 'rework', at: NOW + 3 * H, taskId: 11, session: 's' }] },
    { id: 'b', project: 'app', run: { session: 'old' }, review: { status: 'rejected', at: NOW + H } },
  ] } });
  assert.deepEqual(Object.fromEntries(resolveOutcomes(groupWorks(records), records, rows)), { w1: 'rework', w2: 'accepted', w3: 'discarded' });
});

test('a mark covers the session since the previous mark, can be corrected, and nothing is guessed', () => {
  const work = (key, at, session, extra) => run({ work: key, at, session, ...extra });
  const mark = (session, at, outcome) => outcomeLine({ session, at, outcome, by: 'orchestrator' });
  const records = [work('w1', NOW, 's'), mark('s', NOW + MIN, 'accepted'), mark('s', NOW + 2 * MIN, 'rework'), work('w2', NOW + H, 's'), mark('s', NOW + H + MIN, 'accepted'),
    work('w3', NOW, 'x'), work('w4', NOW, 'y', { stop: true }), work('w5', NOW, 'z', { stop: true }), work('w6', NOW + H, 'z')];
  const out = resolveOutcomes(groupWorks(records), records);
  assert.deepEqual(Object.fromEntries(out), { w1: 'rework', w2: 'accepted', w4: 'discarded' });
  assert.equal(outcomeLine({ session: 's', outcome: 'great' }), null);
});

test('only the orchestrator reads the summary and sets a mark, and only for work the journal knows', async () => {
  const marks = [];
  const usage = { mode: 'off', line: () => '', week: async ({ hidden }) => (hidden('_root') || hidden('app') ? 'HIDDEN' : 'WEEK'), markSession: (session, outcome) => session === 'known' && marks.push([session, outcome]) > 0 };
  const state = { onboarding: { step: 'done' } };
  const bus = createOrchestra({ state, owner: 42, save() {}, agents: () => ['claude'], projects: () => ['app'], sessions: () => [], memory: { context: () => '' },
    scheduler: { schedule: (r) => r, list: () => [], cancel() {} }, notifyApproval: async () => ({ message_id: 1 }), submit: () => ({ queued: true }), usage });
  bus.configure({ chatId: 42, threadId: 0, agent: 'claude' });
  const leader = { generation: state.orchestra.generation, leader: true };
  assert.deepEqual(await bus.tool(leader, { action: 'usage', op: 'week' }), { text: 'WEEK' });
  assert.deepEqual(await bus.tool(leader, { action: 'usage', op: 'mark', session: 'known', outcome: 'rework' }), { session: 'known', outcome: 'rework' });
  assert.deepEqual(marks, [['known', 'rework']]);
  await assert.rejects(bus.tool(leader, { action: 'usage', op: 'mark', session: 'other', outcome: 'rework' }), /No finished work/);
  await assert.rejects(bus.tool(leader, { action: 'usage', op: 'mark', session: 'known', outcome: 'great' }), /accepted, rework or discarded/);
  await assert.rejects(bus.tool({ ...leader, leader: false, projectKey: 'app', agentId: 'claude' }, { action: 'usage', op: 'week' }), /Orchestrator only/);
});

// ---- the summary ------------------------------------------------------------------------------------------------------------

const ACCOUNTS = [{ name: 'Claude', week: { used: 0.4, resetsAt: RESET } }, { name: 'Codex', week: { used: 0.66, resetsAt: RESET } }];

test('spent and left stand side by side, the split of shared growth is called rough, twelve lines at most', () => {
  const r = RESET / 1000, records = [run({ work: 'old', at: NOW - 6.5 * D, usd: 1 })];
  for (let i = 0; i < 12; i++) records.push(run({ work: `o${i}`, at: NOW - i * H, usd: 8 }), run({ work: `s${i}`, at: NOW - i * H, usd: 1, model: 'sonnet', project: `p${i}` }));
  records.push(run({ work: 'lead', at: NOW - H, usd: 90, project: '_root', type: 'lead' }));
  for (const [i, u] of [[0, 0.2], [1, 0.66]]) records.push(codex({ work: `c${i}`, at: NOW - H + i * MIN, start: NOW - 2 * H, tok: tok(5e6, 1000, 2e5), cx: { u0: 0.01, r0: r, u1: u, r1: r, shared: true } }));
  records.push(outcomeLine({ session: 'o1', outcome: 'rework', by: 'orchestrator', at: NOW }));
  const text = weekText(weekSnapshot({ records: records.sort((a, b) => a.at - b.at), accounts: ACCOUNTS, now: NOW }), { tz: 'UTC+3' });
  assert.ok(text.split('\n').length <= MAX_LINES, text);
  assert.match(text, /Codex: 66% of the week spent, 34% left/);
  assert.match(text, /Codex, roughly by tokens: app 100%/);
  assert.match(text, /gpt-x high roughly 3\d% of the week \(2, little data\)/);
  assert.match(text, /Redone: \$8\.0, dropped: \$0\.0 .*known for 1 of 27 tasks/);
  assert.match(text, /Codex takes only 4% of its input from the cache/);
});

test('a project the reader may not know is counted without its name', () => {
  const records = [run({ work: 'a', at: NOW, usd: 3, project: 'vault' }), run({ work: 'b', at: NOW, usd: 1 })];
  const text = weekText(weekSnapshot({ records, accounts: ACCOUNTS, now: NOW, hidden: (key) => key === 'vault' }));
  assert.match(text, /private projects 75%, app 25%/);
  assert.doesNotMatch(text, /vault/);
});

test('with next to nothing in the journal the summary says so', () => {
  const text = weekText(weekSnapshot({ records: parseLedger(''), accounts: [{ name: 'Claude', week: null }], now: NOW }));
  assert.match(text, /little data/);
  assert.match(text, /no fresh reading of the week/);
  assert.match(text, /No advice yet/);
});
