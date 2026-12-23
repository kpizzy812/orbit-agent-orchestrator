// A change of the leader's provider keeps the delegated work; what ends it is told to the leader; approvals never widen.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { createOrchestra } from '../src/orchestra/orchestra.mjs';
import { connectOrchestra } from '../src/orchestra/orchestra-bot.mjs';
import { switchLeaderJob } from '../src/orchestra/leader-switch.mjs';
import { createPrivacy, openPrivacy } from '../src/private/privacy.mjs';

process.env.ORBIT_LANG = 'en';
const OWNER = 42;
const HOUR = 3_600_000;

// The orchestrator core with a queue that only remembers what it was given. `live` is what the bot still runs or keeps.
function core(t, { maxHeavy = 1, privacy = openPrivacy, state = { onboarding: { step: 'done' } }, agent = 'claude' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsw-'));
  const f = { state, clock: { at: 1_000_000 }, sent: [], live: new Set(), cards: [], busy: false };
  let task = 0;
  f.boot = () => {
    f.bus = createOrchestra({ state, dir, owner: OWNER, save() {}, now: () => f.clock.at, maxHeavy: () => maxHeavy, privacy,
      agents: () => ['claude', 'agy', 'codex', 'vast'], projects: () => ['app', 'secret'], getProjectDir: key => `/projects/${key}`, sessions: () => [],
      memory: { context: () => '', finish() {}, tool: () => ({ items: [] }) },
      scheduler: { list: () => [], observe() {}, tick: async () => {}, schedule: () => ({ id: 'x' }), cancel() {} },
      notifyApproval: async () => ({ message_id: 9 }), updateCard: a => { f.cards.push([a.id, a.status]); }, liveWatches: () => f.live,
      submit: (dest, text, meta) => {
        if (f.busy && dest.id !== 'orchestrator') throw Object.assign(new Error('busy'), { code: 'WORKSPACE_BUSY' });
        const item = { id: ++task, jobKey: `k${task}`, projectKey: dest.project, agentId: dest.agent, prompt: text, workdir: `/projects/${dest.project}`, explicitConvId: null, orchestra: { ...meta, target: dest.id } };
        f.bus.approvals.bind(item);
        if (meta.watchId) f.live.add(meta.watchId);
        f.sent.push(item);
        return { queued: true, taskId: item.id };
      } });
  };
  f.boot();
  f.to = (id, place = {}) => f.bus.configure({ chatId: -100, threadId: 7, agent: id, ...place });
  f.to(agent);
  f.route = extra => ({ generation: state.orchestra.generation, leader: true, chatId: -100, threadId: 7, ...extra });
  f.delegate = (text, extra = {}) => f.bus.tool(f.route(), { action: 'delegate', project: 'app', agent: 'codex', text, ...extra });
  f.workers = () => f.sent.filter(x => !x.orchestra.leader);
  f.leader = () => f.sent.filter(x => x.orchestra.leader);
  f.gone = item => f.live.delete(item.orchestra.watchId);
  f.finish = (item, answer = 'All tests passed') => { f.gone(item); return f.bus.finish(item, `c${item.id}`, answer, true); };
  f.tick = async (n = 1) => { while (n--) await f.bus.tick([]); };
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return f;
}

test('a new provider in the same chat keeps delegated work: worker rights, the result and the way back', async t => {
  const f = core(t);
  await f.delegate('check the parser');
  const [item] = f.workers();
  const oldLeader = f.route();
  f.to('agy');
  f.to('claude'); // there and back: the first leader's term must not come alive again
  await assert.rejects(f.bus.tool(oldLeader, { action: 'delegate', project: 'app', agent: 'codex', text: 'more' }), /off or has changed/);
  const worker = { ...item.orchestra, projectKey: 'app', agentId: 'codex', convId: 'c1' };
  assert.ok(await f.bus.tool(worker, { action: 'sessions' }), 'the worker still has its tools');
  await f.finish(item);
  assert.equal(f.leader().length, 1);
  assert.equal(f.leader()[0].agentId, 'claude');
  assert.match(f.leader()[0].prompt, /Result \(CLI finished\): All tests passed/);
  await f.tick(3);
  assert.equal(f.leader().length, 1, 'once');
});

test('a task saved before the mandate existed survives the switch too', async t => {
  const f = core(t);
  await f.delegate('check the parser');
  const [item] = f.workers();
  delete item.orchestra.mandate;
  delete f.state.orchestra.mandate;
  f.to('agy');
  await f.finish(item);
  assert.match(f.leader()[0]?.prompt || '', /All tests passed/);
});

test('a result waiting for the old provider limit goes to the new leader at once', async t => {
  const f = core(t);
  await f.delegate('check the parser');
  f.state.quotaHolds = undefined;
  f.state.orchestra.outbox = [{ id: 'r1', createdAt: f.clock.at, nextAt: f.clock.at + 5 * HOUR, attempts: 0, ok: true, text: 'Parked result', from: 'c1' }];
  f.to('agy');
  await f.tick();
  assert.match(f.leader()[0]?.prompt || '', /Parked result/);
});

test('switching off, another chat and another topic revoke the work and say why', async t => {
  const cases = {
    'switched off': f => { f.bus.disable(); f.to('claude'); },
    'moved to another chat': f => f.to('claude', { chatId: -200 }),
    'another chat or topic': f => f.to('claude', { threadId: 8 }),
  };
  for (const [why, change] of Object.entries(cases)) {
    const f = core(t);
    await f.delegate('check the parser');
    const [item] = f.workers();
    change(f);
    await assert.rejects(f.bus.tool({ ...item.orchestra, projectKey: 'app', agentId: 'codex', convId: 'c1' }, { action: 'sessions' }), /off or has changed/);
    await f.finish(item, 'SECRET OUTCOME');
    await f.tick();
    assert.equal(f.leader().length, 1, why);
    assert.match(f.leader()[0].prompt, /Result \(cancelled\)/);
    assert.match(f.leader()[0].prompt, new RegExp(why));
    assert.match(f.leader()[0].prompt, /app\/codex/);
    assert.doesNotMatch(f.leader()[0].prompt, /SECRET OUTCOME/, 'the result itself stays revoked');
  }
});

test('approvals do not outlive the leader who asked: pending, approved, queued and scoped', async t => {
  const ask = f => f.bus.tool(f.route(), { action: 'delegate', project: 'app', agent: 'codex', text: 'Push the branch', approval: 'push app main' });

  const pending = core(t);
  const request = await ask(pending);
  pending.to('agy');
  pending.to('claude');
  const late = await pending.bus.approvals.decide(request.id, true, OWNER);
  assert.equal(late.changed, false);
  assert.equal(pending.workers().length, 0, 'an old button starts nothing');
  await pending.tick();
  assert.match(pending.leader()[0]?.prompt || '', /push app main.*approval/s, 'the new leader learns that the request is gone');

  const running = core(t);
  await running.bus.approvals.decide((await ask(running)).id, true, OWNER);
  const [item] = running.workers();
  assert.ok(running.bus.approvals.verify(item));
  running.to('agy');
  assert.equal(running.bus.approvals.verify(item), null, 'the proof is not valid in the next term');
  assert.equal(await running.bus.tool({ ...item.orchestra, projectKey: 'app', approvedTask: item }, { action: 'approval' }), null);
  assert.doesNotMatch(running.bus.context(item, item.prompt), /personally confirmed/);
  await running.finish(item, 'Pushed');
  assert.match(running.leader()[0]?.prompt || '', /Pushed/, 'the result is data and still arrives');

  const queued = core(t);
  queued.busy = true;
  await queued.bus.approvals.decide((await ask(queued)).id, true, OWNER);
  assert.equal(queued.state.orchestra.approvals[0].status, 'queued');
  queued.to('agy');
  queued.busy = false;
  await queued.tick(3);
  assert.equal(queued.workers().length, 0, 'a confirmed but unstarted action does not start for another leader');
  assert.match(queued.leader()[0]?.prompt || '', /approval for it is no longer valid/);
  assert.equal(queued.leader().length, 1);
});

test('a read-only scope attached by one leader gives no proof under the next', async t => {
  const f = core(t);
  const granted = f.bus.scopes.grant({ kind: 'logs', project: 'app', hours: 1, actor: OWNER });
  await f.delegate('read the logs', { scope: granted.kind });
  const [item] = f.workers();
  const route = { ...item.orchestra, projectKey: 'app' };
  assert.ok(await f.bus.tool(route, { action: 'scope' }));
  f.to('agy');
  assert.equal(await f.bus.tool(route, { action: 'scope' }), null);
});

test('leaving the private contour still revokes the work, and its brief is not quoted to a cloud leader', async t => {
  const state = { onboarding: { step: 'done' } };
  const privacy = createPrivacy({ state });
  privacy.setPrivate('secret', true);
  privacy.setCloudWorkers(true);
  const f = core(t, { state, privacy, agent: 'vast' });
  await f.delegate('private brief words');
  await f.delegate('sealed brief words', { project: 'secret', agent: 'vast' });
  const items = f.workers();
  assert.equal(items.length, 2);
  f.to('claude');
  for (const item of items) await f.finish(item, 'private outcome');
  await f.tick(3);
  const text = f.leader().map(x => x.prompt).join('\n');
  assert.match(text, /app\/codex/);
  assert.match(text, /left the private mode/);
  assert.doesNotMatch(text, /brief words|private outcome|secret/);
});

test('the heavy queue goes on under a new provider and is cancelled when the orchestrator moves', async t => {
  const f = core(t);
  await f.delegate('one', { heavy: true });
  assert.equal((await f.delegate('two', { heavy: true })).reason, 'host_load');
  f.to('agy');
  await f.finish(f.workers()[0]);
  await f.tick();
  assert.deepEqual(f.workers().map(x => x.prompt), ['one', 'two']);
  await f.finish(f.workers()[1], 'Second is ready');
  assert.match(f.leader().at(-1).prompt, /Second is ready/);

  const m = core(t);
  await m.delegate('one', { heavy: true });
  await m.delegate('two', { heavy: true });
  m.to('claude', { chatId: -300 });
  m.gone(m.workers()[0]);
  await m.tick(4);
  assert.deepEqual(m.workers().map(x => x.prompt), ['one'], 'nothing starts in the new chat by itself');
  assert.deepEqual(m.state.orchestra.heavyQueue, []);
  assert.match(m.leader().map(x => x.prompt).join('\n'), /“two”: the orchestrator was moved/);
});

test('a heavy slot without a task frees itself, also after a restart, and the loss is reported once', async t => {
  const f = core(t, { maxHeavy: 2 });
  await f.delegate('one', { heavy: true });
  await f.delegate('two', { heavy: true });
  await f.delegate('three', { heavy: true });
  const [one, two] = f.workers();
  await f.tick(3);
  assert.equal(f.workers().length, 2, 'while the tasks run or wait nothing is freed');
  // The bot restarts and one of the tasks is not there any more; the other one waits behind a limit.
  f.gone(one);
  f.boot();
  await f.tick(3);
  assert.deepEqual(f.workers().map(x => x.prompt), ['one', 'two', 'three'], 'the queue moves on');
  const w = f.state.orchestra.watch;
  assert.equal(w[one.orchestra.watchId], undefined);
  assert.ok(w[two.orchestra.watchId]);
  const told = f.leader().filter(x => /neither running nor waiting/.test(x.prompt));
  assert.equal(told.length, 1);
  assert.match(told[0].prompt, /“one”/);
  await f.tick(3);
  assert.equal(f.leader().length, 1);
});

test('stale records of an older version free the queue; an already reported one stays quiet', async t => {
  const f = core(t, { maxHeavy: 2 });
  const old = { at: f.clock.at - HOUR, project: 'app', agent: 'codex', heavy: true };
  f.state.orchestra.watch = { a1: { ...old }, a2: { ...old, lost: true }, a3: { ...old, queued: true }, a4: { ...old, queued: false } };
  // a4 left the queue on paper, but the bot stopped before the task was created.
  f.state.orchestra.heavyQueue = ['a3', 'a4'].map(id => ({ id, dest: { project: 'app', agent: 'codex', id: null }, text: `job ${id}`, meta: { watchId: id, heavy: true, replyTo: 'orchestrator', from: 'orchestrator', chain: ['orchestrator'], automatic: true } }));
  await f.tick(3);
  assert.deepEqual(f.workers().map(x => x.prompt), ['job a3', 'job a4']);
  assert.equal(f.leader().length, 1);
  assert.match(f.leader()[0].prompt, /no longer|will not return a result: 1\b/);
});

test('many tasks dropped together make one report', async t => {
  const f = core(t);
  for (let i = 0; i < 5; i++) await f.delegate(`part ${i}`);
  await f.bus.tool(f.route(), { action: 'delegate', project: 'app', agent: 'codex', text: 'part 5' });
  for (const item of f.workers()) f.gone(item);
  await f.tick(3);
  assert.equal(f.leader().length, 1);
  assert.match(f.leader()[0].prompt, /not return a result: 6/);
});

test('a worker result the old leader was reading is handed to the new one; other started turns are not repeated', () => {
  const turn = (id, orchestra) => ({ id, jobKey: 'orchestra:leader', chatId: 1, threadId: 0, projectKey: '_root', agentId: 'claude', prompt: `turn ${id}`, resumeAfterRestart: true,
    orchestra: { generation: 'g1', leader: true, automatic: true, ...orchestra } });
  const run = (task, extra) => {
    const queues = new Map(), state = { jobs: { 'orchestra:leader': { active: task, queued: [] } } };
    switchLeaderJob({ leadKey: 'orchestra:leader', fromAgent: 'claude', toAgent: 'agy', fromGeneration: 'g1', toGeneration: 'g2', chatId: 1, threadId: 0, state, queues,
      activeJobs: new Map([['orchestra:leader', { task, ...extra }]]), startingJobs: new Map(), limitHeld: new Map(), save() {}, releaseLimitHold() {}, stopActiveJob() {}, startTask() {} });
    return queues.get('orchestra:leader') || [];
  };
  const [again] = run(turn(1, { deliveryId: 'd1', from: 'w1' }));
  assert.equal(again?.agentId, 'agy');
  assert.equal(again.orchestra.generation, 'g2');
  assert.match(again.prompt, /leader was switched[\s\S]*turn 1$/);
  assert.deepEqual(run(turn(2, {})), []);
  assert.deepEqual(run(turn(3, { deliveryId: 'timer' })), []);
  assert.deepEqual(run(turn(4, { deliveryId: 'd1', from: 'w1' }), { finishing: true }), [], 'already answered');
});

// The smallest reading of Telegram's rule: known tags only, properly nested. Returns the complaint or null.
function telegramRefuses(text) {
  const open = [];
  for (const m of String(text).matchAll(/<(\/?)([^\s>]*)[^>]*>?/g)) {
    if (!/^(b|strong|i|em|u|ins|s|strike|del|span|a|code|pre|blockquote|tg-spoiler|tg-emoji)$/.test(m[2])) return `Unsupported start tag "${m[2]}"`;
    if (!m[1]) open.push(m[2]);
    else if (open.pop() !== m[2]) return `Unmatched end tag "${m[2]}"`;
  }
  return open.length ? `Can't find end tag for "${open.at(-1)}"` : null;
}

test('end to end: delegated, leader switched, bot restarted: the task goes on and the result comes back; the decisions screen opens', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lsw-e2e-'));
  const projects = path.join(home, 'projects'), dir = path.join(home, '.local/share/agy-bot');
  fs.mkdirSync(path.join(projects, 'demo'), { recursive: true });
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ currentProject: 'demo', currentAgent: 'agy', onboarding: { step: 'done' } }));
  const runs = path.join(home, 'runs'), may = path.join(home, 'may-finish');
  const cli = path.join(home, 'cli.mjs');
  // One fake CLI for the three agents. The worker (codex) hangs until the flag file appears.
  fs.writeFileSync(cli, `#!/usr/bin/env node
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
const args = process.argv.slice(2);
const kind = args[0] === 'exec' ? 'codex' : process.env.FAKE_KIND || (args.includes('stream-json') && args.includes('--verbose') ? 'claude' : 'agy');
let stdin = '';
if (kind === 'claude') { process.stdin.on('data', c => { stdin += c; }); await new Promise(r => { process.stdin.on('end', r); setTimeout(r, 1000); }); }
const prompt = args.join(' ') + stdin;
fs.appendFileSync(${JSON.stringify(runs)}, JSON.stringify({ kind, prompt }) + '\\n');
const say = x => console.log(JSON.stringify(x));
if (kind === 'codex') {
  say({ type: 'thread.started', thread_id: 'worker-1' });
  while (!fs.existsSync(${JSON.stringify(may)})) await new Promise(r => setTimeout(r, 50));
  say({ type: 'item.completed', item: { type: 'agent_message', text: 'WORKER DONE' } });
  say({ type: 'turn.completed' });
} else if (kind === 'claude') {
  say({ type: 'system', subtype: 'init', session_id: 'claude-1' });
  say({ type: 'result', is_error: false, result: prompt.includes('WORKER DONE') ? 'FINAL FROM CLAUDE' : 'other', session_id: 'claude-1' });
} else {
  say({ event: 'init', conversation_id: 'agy-1' });
  if (prompt.includes('delegate now')) execFileSync(process.execPath, [${JSON.stringify(path.resolve('scripts/orchestra-call.mjs'))}], { input: JSON.stringify({ action: 'delegate', project: 'demo', agent: 'codex', text: 'long check' }) });
  say({ event: 'result', result: { response: 'accepted', conversation_id: 'agy-1' } });
}
process.exit(0);
`, { mode: 0o700 });

  const sent = [], refused = [];
  let errors = '', child = null;
  const boot = () => {
    child = spawn(process.execPath, [path.resolve('src/bot/bot.mjs')], { cwd: home, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      env: { HOME: home, PATH: process.env.PATH, OWNER_ID: '123', PROJECTS_DIR: projects, AGY_BIN: cli, CODEX_BIN: cli, CLAUDE_BIN: cli, DEFAULT_AGENT: 'agy', ORBIT_LANG: 'en', AGY_WORKER_MODE: '1' } });
    const self = child;
    child.stderr.on('data', c => { errors += c; });
    child.on('message', m => {
      if (m.type !== 'request') return;
      const bad = m.payload?.parse_mode === 'HTML' && telegramRefuses(m.payload.text);
      if (bad) { refused.push(bad); return self.send({ type: 'response', id: m.id, result: { ok: false, error_code: 400, description: `Bad Request: can't parse entities: ${bad}` } }); }
      if (['sendMessage', 'sendRichMessage', 'editMessageText'].includes(m.method)) sent.push(m.payload);
      self.send({ type: 'response', id: m.id, result: { ok: true, result: { message_id: m.id } } });
    });
  };
  const halt = async () => { if (child?.exitCode === null && child.signalCode === null) await new Promise(r => { child.once('exit', r); child.kill(); }); };
  t.after(async () => { fs.writeFileSync(may, ''); await halt(); await delay(100); fs.rmSync(home, { recursive: true, force: true }); });
  const read = () => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')); } catch { return {}; } };
  const ran = () => (fs.existsSync(runs) ? fs.readFileSync(runs, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : []);
  const until = async (what, fn, ms = 20_000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (fn()) return; await delay(40); }
    throw new Error(`Timed out: ${what}\n${errors.slice(-2500)}\nruns: ${ran().map(r => `${r.kind}: ${r.prompt.slice(0, 160)} … ${r.prompt.slice(-160)}`).join('\n')}\norchestra: ${JSON.stringify({ watch: read().orchestra?.watch, outbox: read().orchestra?.outbox, events: read().orchestra?.events, jobs: Object.keys(read().jobs || {}) })}\nsent: ${sent.map(p => p.text).join('\n--\n').slice(-1500)}`);
  };
  let id = 10;
  const say = text => child.send({ type: 'update', update: { message: { chat: { id: 123, type: 'private' }, from: { id: 123 }, text, message_id: ++id } } });

  boot();
  say('/orchestrator on');
  await until('orchestrator on', () => read().orchestra?.enabled);
  say('/o delegate now');
  const worker = () => Object.values(read().jobs || {}).map(j => j.active).find(x => x?.agentId === 'codex');
  await until('the worker runs with a known session', () => worker()?.explicitConvId === 'worker-1');
  await until('the leader is idle', () => !read().jobs['orchestra:leader']);

  say('/orchestrator agent claude');
  await until('the leader is Claude', () => read().orchestra.agent === 'claude');
  await halt();
  assert.ok(worker(), 'the interrupted task is saved');
  boot();
  await until('the task started again', () => ran().filter(r => r.kind === 'codex').length === 2);
  fs.writeFileSync(may, '');
  await until('the new leader answered the result', () => sent.some(p => JSON.stringify(p).includes('FINAL FROM CLAUDE')));
  assert.equal(ran().filter(r => r.kind === 'claude' && r.prompt.includes('WORKER DONE')).length, 1);
  await until('nothing is left registered', () => !Object.keys(read().orchestra.watch || {}).length);

  say('/card decisions');
  await until('the empty decisions list with its usage line', () => sent.some(p => /No decisions yet/.test(p.text)));
  assert.deepEqual(refused, []);
});
