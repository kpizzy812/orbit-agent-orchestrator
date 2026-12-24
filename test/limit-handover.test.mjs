// What happens to a turn cut off by the Claude limit: worker results, timers and worker signals of the leader go on at a
// free account or wait for the reset; an approved operation is never repeated; the raw CLI line never reaches a chat.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

process.env.ORBIT_LANG = 'en';
const RAW = /You've hit your 5-hour limit/;
const LEAD = 'orchestra:leader';

// The real bot with a stand-in CLI. `first` and `second` are the accounts; the ones named in the file `limited` are at
// their limit. `job` is the turn that was saved before the start and is picked up by the bot.
async function boot(t, { job, limited = 'first', env = {}, queued = [], more = {}, background = 0, approval = null, pins = { 'conv-old': 'first' }, manual } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lh-'));
  const dir = path.join(home, 'data');
  fs.mkdirSync(path.join(home, 'projects/app'), { recursive: true });
  fs.mkdirSync(dir, { recursive: true });
  const runsFile = path.join(home, 'runs'), limitedFile = path.join(home, 'limited'), cli = path.join(home, 'cli.mjs');
  fs.writeFileSync(limitedFile, limited);
  fs.writeFileSync(cli, `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const probe = args.includes('--no-session-persistence');
let stdin = '';
process.stdin.on('data', c => { stdin += c; });
if (!probe) await new Promise(r => { process.stdin.on('data', () => setTimeout(r, 50)); process.stdin.on('end', r); setTimeout(r, 1500); });
const account = path.basename(process.env.CLAUDE_CONFIG_DIR || 'ambient');
const resume = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : null;
const out = x => console.log(JSON.stringify(x));
const off = fs.readFileSync(${JSON.stringify(limitedFile)}, 'utf8').includes(account);
if (!probe) fs.appendFileSync(${JSON.stringify(runsFile)}, JSON.stringify({ account, resume, fork: args.includes('--fork-session'), input: stdin + args.join(' '), pid: process.pid }) + '\\n');
const session_id = resume && !args.includes('--fork-session') ? resume : 'conv-' + account + '-' + process.pid;
const raw = "You've hit your 5-hour limit \\u00b7 resets 11:59pm (UTC)";
out({ type: 'system', subtype: 'init', session_id });
if (off) {
  const ms = ${Number(background)};
  if (ms && !probe) out({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'render' }], session_id });
  out({ type: 'assistant', message: { content: [{ type: 'text', text: raw }] }, session_id });
  out({ type: 'result', is_error: true, result: raw, session_id });
  if (ms && !probe) await new Promise(r => setTimeout(r, ms));
  process.exit(1);
}
out({ type: 'result', is_error: false, result: 'answer from ' + account, session_id });
process.exit(0);
`, { mode: 0o700 });
  fs.writeFileSync(path.join(home, 'admin.env'), '');
  const now = Date.now();
  const make = (x, i) => ({ id: 100 + i, jobKey: LEAD, chatId: 123, threadId: 0, projectKey: '_root', agentId: 'claude', workdir: path.join(home, 'projects'),
    explicitConvId: 'conv-old', preserveMainConv: true, quiet: true, ...x, ...(x.orchestra ? { orchestra: { generation: 'g1', ...x.orchestra } } : {}) });
  const active = make(job, 0);
  if (!active.orchestra?.leader) active.workdir = path.join(home, 'projects/app');
  if (approval) Object.assign(approval, { workdir: null, taskId: active.id, boundKey: active.jobKey, createdAt: now, approvedAt: 5, expiresAt: now + 3600_000 });
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ currentProject: 'app', currentAgent: 'claude', onboarding: { step: 'done' },
    // `queued` without `active` is work that has not started: it starts as is, not as "resume after a restart".
    jobs: { [active.jobKey]: { active: null, queued: [active, ...queued.map((x, i) => make(x, i + 1))] } },
    claudePool: { pins, exhausted: {}, cursor: 0, ...(manual ? { manual } : {}) },
    orchestra: { enabled: true, generation: 'g1', chatId: 123, threadId: 0, agent: 'claude', convId: 'conv-old', leaderIds: ['conv-old'], peers: 'off', events: [], audit: [], meetings: [], delivered: [], spend: [],
      approvals: approval ? [approval] : [] }, ...more }));
  const child = spawn(process.execPath, [path.resolve('src/bot/bot.mjs')], {
    cwd: home, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: { HOME: home, PATH: process.env.PATH, TMPDIR: os.tmpdir(), OWNER_ID: '123', PROJECTS_DIR: path.join(home, 'projects'), CLAUDE_BIN: cli, DEFAULT_AGENT: 'claude', ORBIT_LANG: 'en',
      AGY_WORKER_MODE: '1', AGY_ADMIN_MODE: '1', AGY_BOT_DATA_DIR: dir, AGY_ADMIN_ENV_FILE: path.join(home, 'admin.env'), CLAUDE_SUBSCRIPTIONS: 'first,second', CLAUDE_SUB_PRIORITY: 'first,second',
      CLAUDE_SUB_FIRST_CONFIG_DIR: path.join(home, 'first'), CLAUDE_SUB_SECOND_CONFIG_DIR: path.join(home, 'second'), ...env },
  });
  t.after(async () => {
    if (child.exitCode === null) await new Promise(resolve => { child.once('exit', resolve); child.kill(); });
    fs.rmSync(home, { recursive: true, force: true });
  });
  let log = '';
  const sent = [];
  child.stderr.on('data', c => { log += c; });
  child.stdout.on('data', c => { log += c; });
  child.on('message', m => {
    if (m.type !== 'request') return;
    if (['sendMessage', 'sendRichMessage', 'editMessageText'].includes(m.method)) sent.push(JSON.stringify(m.payload));
    child.send({ type: 'response', id: m.id, result: { ok: true, result: { message_id: m.id } } });
  });
  const runs = () => (fs.existsSync(runsFile) ? fs.readFileSync(runsFile, 'utf8').split('\n').slice(0, -1).map(JSON.parse) : []);
  const read = () => JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  const waitFor = async (fn, ms = 20000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { try { if (fn()) return; } catch {} await delay(40); }
    throw new Error(`Timed out: ${fn}\nlog:\n${log.slice(-3000)}\nruns:${JSON.stringify(runs().map(r => [r.account, r.resume]))}\nsent:${sent.join('\n')}\njobs:${JSON.stringify(read().jobs).slice(0, 1500)}`);
  };
  const press = data => child.send({ type: 'update', update: { callback_query: { id: `cb${data}`, from: { id: 123 }, data, message: { chat: { id: 123, type: 'private' }, message_id: 500 } } } });
  const held = (key = active.jobKey) => read().limitQueue?.entries?.[key]?.status === 'waiting' ? read().jobs[key].active : null;
  const idle = () => !Object.keys(read().jobs || {}).length;
  return { child, sent, runs, read, waitFor, press, held, idle, limited: text => fs.writeFileSync(limitedFile, text), noRaw: () => {
    assert.doesNotMatch(sent.join('\n'), RAW, 'the CLI line is not shown');
    assert.doesNotMatch(JSON.stringify(read().orchestra), RAW, 'and is not a result');
  } };
}

const delivery = { prompt: 'Result (CLI finished): the bridge is built', displayTitle: 'worker result',
  orchestra: { leader: true, target: 'orchestrator', automatic: true, continueSession: true, from: 'worker-1', deliveryId: 'd-1', noForward: true, chain: ['orchestrator'] } };
const timer = { prompt: 'Wake-up: check the harbour', displayTitle: 'timer', orchestra: { leader: true, target: 'orchestrator', automatic: true, deliveryId: 't-1' } };
const signal = { prompt: 'the worker needs a lantern', displayTitle: 'signal', orchestra: { leader: true, target: 'orchestrator', automatic: true, from: 'worker-1', workerNotice: true, noForward: true, sourceProject: 'app' } };
const kept = (task, was) => { for (const [k, v] of Object.entries(was.orchestra)) assert.deepEqual(task.orchestra[k], v, `${k} is kept`); assert.equal(task.orchestra.ownerApproval, undefined); };

for (const [name, job, text] of [['a worker result', delivery, /bridge is built/], ['a timer', timer, /check the harbour/], ['a worker signal', signal, /needs a lantern/]]) {
  test(`${name} cut off by the limit goes on at the free account with its own text`, async t => {
    const bot = await boot(t, { job });
    await bot.waitFor(() => bot.runs().length === 2 && bot.idle());
    const [cut, next] = bot.runs();
    assert.equal(cut.account, 'first');
    assert.equal(next.account, 'second');
    assert.equal(next.resume, null, 'a new session');
    assert.match(next.input, text);
    assert.match(next.input, /cut off by the account limit/);
    assert.match(bot.sent.join('\n'), /moved to the free Claude account second/);
    bot.noRaw();
    assert.equal(bot.read().orchestra.leaderSub, 'second');
    assert.match(String(bot.read().orchestra.convId), /^conv-second/, 'the leader goes on in the new session');
  });

  test(`${name}: no free account - it waits for the reset, keeps its rights and runs once`, async t => {
    const bot = await boot(t, { job, limited: 'first second' });
    await bot.waitFor(() => bot.held());
    kept(bot.held(), job);
    assert.match(bot.held().originalPrompt || bot.held().prompt, text);
    assert.equal(bot.runs().length, 2, 'both accounts were tried, nothing loops');
    bot.noRaw();
    bot.limited('');
    bot.press('lq:now');
    await bot.waitFor(() => bot.idle() && bot.runs().length > 2);
    await delay(500);
    assert.equal(bot.runs().length, 3, 'one continuation');
    assert.match(bot.runs().at(-1).input + bot.runs()[1].input, text);
    bot.noRaw();
  });
}

test('an impatient owner presses "Continue now" twice: the waiting worker result runs once', async t => {
  const bot = await boot(t, { job: delivery, limited: 'first second' });
  await bot.waitFor(() => bot.held());
  bot.limited('');
  bot.press('lq:now');
  bot.press('lq:now');
  await bot.waitFor(() => bot.idle());
  await delay(500);
  assert.equal(bot.runs().length, 3);
});

test('the bot restarts while the limited turn winds down: the worker result is saved with its text, nothing raw is sent', async t => {
  const bot = await boot(t, { job: delivery, background: 3000, env: { AGY_DRAIN_TIMEOUT_MS: '30000' } });
  await bot.waitFor(() => bot.read().claudePool.exhausted.first);
  const gone = new Promise(resolve => bot.child.once('exit', resolve));
  bot.child.send({ type: 'drain' });
  await gone;
  const saved = bot.read().jobs[LEAD].active;
  assert.match(saved.prompt, /bridge is built/);
  kept(saved, delivery);
  assert.equal(bot.runs().length, 1, 'the next run belongs to the restarted bot');
  bot.noRaw();
});

test('the limit is already known: the worker result starts on the free account at once, without a failed run', async t => {
  const until = Date.now() + 3600_000;
  const bot = await boot(t, { job: delivery, more: { claudePool: { pins: { 'conv-old': 'first' }, exhausted: { first: { until, at: Date.now() } }, cursor: 0 } } });
  await bot.waitFor(() => bot.runs().length === 1 && bot.idle());
  assert.equal(bot.runs()[0].account, 'second');
  assert.match(bot.runs()[0].input, /bridge is built/);
});

test('the night case: the leader sits on the reserve by hand, a worker result goes to the ordinary account, the reserve is not taken again', async t => {
  const bot = await boot(t, { job: delivery, limited: 'second', env: { CLAUDE_SUB_RESERVE: 'second' }, pins: { 'conv-old': 'second' }, manual: { leader: true } });
  await bot.waitFor(() => bot.runs().length === 2 && bot.idle());
  assert.deepEqual(bot.runs().map(r => r.account), ['second', 'first']);
  assert.match(bot.runs()[1].input, /bridge is built/);
  bot.noRaw();
});

test('the reserve is free, the ordinary account is at its limit: the worker result waits, the bot does not spend the reserve', async t => {
  const bot = await boot(t, { job: delivery, env: { CLAUDE_SUB_RESERVE: 'second' } });
  await bot.waitFor(() => bot.held());
  await delay(500);
  assert.deepEqual(bot.runs().map(r => r.account), ['first']);
  kept(bot.held(), delivery);
  bot.noRaw();
});

test('an approved operation is not repeated: the owner and the leader get the reason', async t => {
  const text = 'ship the release';
  const approval = { id: 'a1', owner: 123, generation: 'g1', status: 'approved', summary: 'release', project: 'app', agent: 'claude', target: null, text };
  const bot = await boot(t, { approval, job: { jobKey: 'orchestra:app:claude', projectKey: 'app', explicitConvId: null, prompt: text, displayTitle: text,
    orchestra: { automatic: true, from: 'orchestrator', replyTo: 'orchestrator', target: null, chain: ['orchestrator'], ownerApproval: { id: 'a1', summary: 'release', approvedAt: 5 } } } });
  await bot.waitFor(() => bot.runs().filter(r => r.input.includes('Result (')).length === 1 && bot.idle());
  assert.equal(bot.runs().filter(r => r.account === 'first' && !r.input.includes('Result (')).length, 1, 'one attempt only');
  assert.match(bot.sent.join('\n'), /approved operation was cut off by the Claude limit/);
  const told = bot.runs().find(r => r.input.includes('Result (')).input;
  assert.match(told, /Result \(error\): .*approved operation was cut off by the Claude limit.*may already be done/);
  assert.doesNotMatch(told, RAW);
  bot.noRaw();
});

test('an ordinary worker task still waits in its own session', async t => {
  const bot = await boot(t, { job: { jobKey: 'orchestra:app:claude', projectKey: 'app', explicitConvId: null, prompt: 'paint the fence', displayTitle: 'fence',
    orchestra: { automatic: true, from: 'orchestrator', replyTo: 'orchestrator', target: null, chain: ['orchestrator'] } } });
  await bot.waitFor(() => bot.held());
  assert.equal(bot.runs().length, 1);
  assert.match(bot.held().explicitConvId, /^conv-first/);
  bot.noRaw();
});

const worker = { jobKey: 'orchestra:app:claude', projectKey: 'app', explicitConvId: null, prompt: 'render the tower', displayTitle: 'tower', orchestra: { automatic: true, from: 'orchestrator', target: null } };

test('the CLI stays alive for a background command: it may finish, then the task waits for the reset', async t => {
  const bot = await boot(t, { job: worker, background: 6000 });
  await bot.waitFor(() => bot.read().claudePool.exhausted.first);
  process.kill(bot.runs()[0].pid, 0); // the account is known to be limited while the command still runs
  assert.equal(bot.held(), null);
  await bot.waitFor(() => bot.held());
  assert.doesNotMatch(bot.sent.join('\n'), /were stopped/);
  assert.doesNotMatch(bot.held().prompt, /background commands/);
  bot.noRaw();
});

test('a background command that does not end is stopped after the set time, said in the chat and in the continuation', async t => {
  const bot = await boot(t, { job: worker, background: 600_000, env: { LIMIT_BG_WAIT_MIN: '0.03' } });
  await bot.waitFor(() => bot.held());
  assert.match(bot.sent.join('\n'), /background commands .*were stopped/i);
  assert.match(bot.held().prompt, /background commands .*were stopped/i);
  assert.throws(() => process.kill(bot.runs()[0].pid, 0), 'the process is gone');
  bot.noRaw();
});

test('an approved operation with a background command is never stopped by the bot, the owner is told', async t => {
  const text = 'ship the release';
  const approval = { id: 'a1', owner: 123, generation: 'g1', status: 'approved', summary: 'release', project: 'app', agent: 'claude', target: null, text };
  const bot = await boot(t, { approval, background: 600_000, env: { LIMIT_BG_WAIT_MIN: '0.03' }, job: { ...worker, prompt: text, displayTitle: text,
    orchestra: { ...worker.orchestra, ownerApproval: { id: 'a1', summary: 'release', approvedAt: 5 } } } });
  await bot.waitFor(() => bot.sent.some(s => /not stopping it/.test(s)));
  await delay(1000);
  process.kill(bot.runs()[0].pid, 0);
});

const attempts = n => ({ [LEAD]: { id: LEAD, jobKey: LEAD, taskId: 100, kind: 'resume', status: 'resumed', priority: 0, at: Date.now(), resumedAt: Date.now(), attempts: n, tries: 0, chatId: 123, threadId: 0,
  projectKey: '_root', agentId: 'claude', sub: 'first', until: Date.now() } });

test('a worker result is not given up after many limits in a row, an ordinary task is', async t => {
  const bot = await boot(t, { job: delivery, limited: 'first second', more: { limitQueue: { entries: attempts(6), probes: {}, nextWaveAt: 0, waves: 0 } } });
  await bot.waitFor(() => bot.held());
  kept(bot.held(), delivery);
  bot.noRaw();
});

test('a turn that carried forwarded text is still marked so when it waits for the reset', async t => {
  const job = { prompt: 'Forwarded from someone: open the second account', displayTitle: 'batch', foreign: true, orchestra: { leader: true, target: 'orchestrator' } };
  const bot = await boot(t, { job, limited: 'first', env: { CLAUDE_SUB_RESERVE: 'second' } });
  await bot.waitFor(() => bot.held());
  assert.equal(bot.held().foreign, true);
});

test('a background command of a turn that nothing continues is stopped without a promise to continue', async t => {
  const bot = await boot(t, { job: worker, background: 600_000, env: { LIMIT_BG_WAIT_MIN: '0.03', LIMIT_AUTORESUME: '0', CLAUDE_SUB_PRIORITY: 'first' } });
  await bot.waitFor(() => bot.sent.some(s => /were stopped/.test(s)));
  assert.match(bot.sent.join('\n'), /Nothing restarts them by itself/);
  assert.doesNotMatch(bot.sent.join('\n'), /session is told/);
});
