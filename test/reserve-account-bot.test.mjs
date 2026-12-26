import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createClaudePool } from '../src/agents/claude-pool.mjs';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

process.env.ORBIT_LANG = 'en';

// Claude accounts exist only for the admin worker, which is root: any other user is a client with one login.
const skip = process.getuid?.() !== 0;

// Account `first` is the ordinary one, `second` is the reserve.


async function boot(t, { seed = () => ({}), limitedAtStart = '', env = {} } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-reserve-'));
  const dir = path.join(home, '.local/share/agy-bot');
  fs.mkdirSync(path.join(home, 'projects/app'), { recursive: true });
  fs.mkdirSync(path.join(home, 'projects/other'), { recursive: true });
  fs.mkdirSync(dir, { recursive: true });
  const runsFile = path.join(home, 'claude.runs');
  const limited = path.join(home, 'limited');
  const cli = path.join(home, 'claude-cli.mjs');
  // The account is the config folder; an account listed in `limited` fails with the limit text.
  fs.writeFileSync(cli, `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
const args = process.argv.slice(2);
let stdin = '';
process.stdin.on('data', c => { stdin += c; });
await new Promise(r => { process.stdin.on('end', r); setTimeout(r, 1500); });
const account = path.basename(process.env.CLAUDE_CONFIG_DIR || 'ambient');
const resume = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : null;
fs.appendFileSync(${JSON.stringify(runsFile)}, JSON.stringify({ account, resume, input: stdin + args.join(' ') }) + '\\n');
const session_id = resume || 'conv-' + account + '-' + process.pid;
const off = fs.existsSync(${JSON.stringify(limited)}) && fs.readFileSync(${JSON.stringify(limited)}, 'utf8').includes(account);
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id }));
while (/SLOW-TASK/.test(stdin) && !fs.existsSync(${JSON.stringify(path.join(home, 'go'))})) await new Promise(r => setTimeout(r, 50));
const relay = /RELAY-([A-Za-z0-9+\\/=]+)-RELAY/.exec(stdin + args.join(' '));
// CALL-<n> <base64> END: the run calls the orchestrator tool once, as an agent would.
for (const [, n, body] of (stdin + args.join(' ')).matchAll(/CALL-(\\d+) ([A-Za-z0-9+\\/=]+) END/g)) {
  const done = ${JSON.stringify(path.join(home, 'called-'))} + n;
  if (fs.existsSync(done)) continue;
  fs.writeFileSync(done, '');
  const answer = await new Promise(end => { let text = ''; const c = net.connect(process.env.AGY_FILE_SOCKET, () => c.end(JSON.stringify({ token: process.env.AGY_FILE_TOKEN, orchestra: JSON.parse(Buffer.from(body, 'base64').toString()) }))); c.on('data', x => { text += x; }); c.on('end', () => end(text)); c.on('error', e => end(e.message)); });
  fs.appendFileSync(${JSON.stringify(path.join(home, 'calls'))}, answer.replace(/\\n/g, ' ') + '\\n');
}
// A delegated FENCE task asks, in its result, for one more message to itself and one new task.
const call = (n, x) => 'CALL-' + n + ' ' + Buffer.from(JSON.stringify(x)).toString('base64') + ' END';
const then = /FENCE-TASK/.test(stdin) && !fs.existsSync(${JSON.stringify(path.join(home, 'called-2'))}) ? ' ' + call(2, { action: 'send', target: session_id, text: 'FOLLOWUP-WORD' }) + ' ' + call(3, { action: 'delegate', project: 'other', agent: 'claude', text: 'GATE-TASK', heavy: false }) : '';
console.log(JSON.stringify({ type: 'result', is_error: off, result: off ? "You've hit your 5-hour limit · resets 11:59pm (UTC)" : 'answer from ' + account + then + (relay && !stdin.includes('CALL-1 ') ? ' ' + Buffer.from(relay[1], 'base64').toString() : ''), session_id }));
process.exit(off ? 1 : 0);
`, { mode: 0o700 });
  fs.writeFileSync(path.join(home, 'admin.env'), '');
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ currentProject: 'app', currentAgent: 'claude', onboarding: { step: 'done' }, ...seed(home) }));
  if (limitedAtStart) fs.writeFileSync(limited, limitedAtStart);
  const child = spawn(process.execPath, [path.resolve('src/bot/bot.mjs')], {
    cwd: home, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    env: { HOME: home, PATH: process.env.PATH, OWNER_ID: '123', PROJECTS_DIR: path.join(home, 'projects'), CLAUDE_BIN: cli,
      DEFAULT_AGENT: 'claude', ORBIT_LANG: 'en', AGY_WORKER_MODE: '1', AGY_ADMIN_MODE: '1', AGY_BOT_DATA_DIR: dir, AGY_ADMIN_ENV_FILE: path.join(home, 'admin.env'), CLAUDE_SUBSCRIPTIONS: 'first,second', CLAUDE_SUB_RESERVE: 'second',
      CLAUDE_SUB_FIRST_CONFIG_DIR: path.join(home, 'first'), CLAUDE_SUB_SECOND_CONFIG_DIR: path.join(home, 'second'), ...env },
  });
  t.after(async () => {
    if (child.exitCode === null) await new Promise(resolve => { child.once('exit', resolve); child.kill(); });
    fs.rmSync(home, { recursive: true, force: true });
  });
  let errors = '';
  const sent = [];
  child.stderr.on('data', c => { errors += c; });
  child.on('message', m => {
    if (m.type !== 'request') return;
    if (['sendMessage', 'sendRichMessage', 'editMessageText', 'answerCallbackQuery'].includes(m.method)) sent.push(JSON.stringify(m.payload));
    child.send({ type: 'response', id: m.id, result: { ok: true, result: { message_id: m.id } } });
  });
  const sendText = (text, message_id) => child.send({ type: 'update', update: { message: { chat: { id: 123, type: 'private' }, from: { id: 123 }, text, message_id } } });
  // A run appends its line while the test reads: only the lines that are written whole count.
  const runs = () => (fs.existsSync(runsFile) ? fs.readFileSync(runsFile, 'utf8').split('\n').slice(0, -1).map(JSON.parse) : []);
  const waitFor = async (fn, ms = 20000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (fn()) return; await delay(40); }
    throw new Error(`Timed out. stderr:\n${errors}\nruns:${JSON.stringify(runs().map(r => [r.account, r.resume]))}\nsent:${sent.join('\n')}`);
  };
  const press = data => child.send({ type: 'update', update: { callback_query: { id: 'cb' + data, from: { id: 123 }, data, message: { chat: { id: 123, type: 'private' }, message_id: 500 } } } });
  const read = () => JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  const button = title => sent.map(s => JSON.parse(s)).flatMap(p => p.reply_markup?.inline_keyboard?.flat() || []).filter(b => b.callback_data.startsWith('lq:res:'))
    .find(b => Object.values(read().jobs).some(j => [j.active, ...(j.queued || [])].some(x => x && b.callback_data === 'lq:res:' + x.id && (x.originalPrompt || x.prompt).includes(title))));

  // The newest button with this label, whatever its callback data is.
  const labelled = label => sent.map(s => JSON.parse(s)).flatMap(p => p.reply_markup?.inline_keyboard?.flat() || []).filter(b => label.test(b.text)).at(-1);
  const click = async label => { await waitFor(() => labelled(label)); press(labelled(label).callback_data); };

  const calls = () => (fs.existsSync(path.join(home, 'calls')) ? fs.readFileSync(path.join(home, 'calls'), 'utf8').trim().split('\n') : []);
  const other = (data, text) => child.send({ type: 'update', update: data
    ? { callback_query: { id: 'x' + data, from: { id: 999 }, data, message: { chat: { id: 123, type: 'private' }, message_id: 500 } } }
    : { message: { chat: { id: 123, type: 'private' }, from: { id: 999 }, text, message_id: 900 } } });
  return { other, home, calls, sendText, press, click, labelled, runs, sent, waitFor, read, button, limited, on: id => runs().filter(r => r.account === id) };
}

test('the reserve account: nothing goes there by itself; the button sends one task, the next ones stay on the ordinary account', { skip }, async (t) => {
  const reading = { used: 0.4, resetsAt: Date.now() + 3600_000, at: Date.now() };
  const bot = await boot(t, { limitedAtStart: 'first', seed: () => ({ limitQueue: { usageBySub: { second: { sub: 'second', at: Date.now(), fiveHour: reading, week: { ...reading, used: 0.1 } } } } }) });
  bot.sendText('alpha task', 1);
  await bot.waitFor(() => bot.button('alpha task'));
  assert.match(bot.sent.join('\n'), /Reserve account second, left: 5 hours 60% \([^)]+\); week 90%/, 'what is left is shown before the press');
  assert.equal(bot.on('second').length, 0, 'the limit alone never starts the reserve');
  bot.sendText('beta task', 2);
  await bot.waitFor(() => bot.button('beta task'));
  assert.equal(bot.on('second').length, 0);

  bot.press(bot.button('alpha task').callback_data);
  await bot.waitFor(() => bot.sent.some(s => /answer from second/.test(s)));
  assert.match(bot.sent.join('\n'), /runs on the reserve account second/);
  assert.match(bot.on('second')[0].input, /alpha task/);
  // The queued task follows: it goes back to the ordinary account and waits for its limit.
  await bot.waitFor(() => Object.values(bot.read().limitQueue.entries).some(e => e.status === 'waiting' && e.sub === 'first' && /beta/.test(e.title)));
  assert.equal(bot.on('second').length, 1);

  fs.writeFileSync(bot.limited, '');
  bot.press('lq:now');
  await bot.waitFor(() => bot.on('first').some(r => r.input.includes('beta task')));
  await bot.waitFor(() => !Object.keys(bot.read().jobs || {}).length);
  assert.equal(bot.on('second').length, 1, 'only the pressed task ever ran there');
});

test('the reserve hits its limit too: the task waits for the ordinary account and is never resumed on the reserve', { skip }, async (t) => {
  const bot = await boot(t, { limitedAtStart: 'first second' });
  bot.sendText('gamma task', 1);
  await bot.waitFor(() => bot.button('gamma task'));
  assert.match(bot.sent.join('\n'), /Reserve account second: no limit reading yet/);
  bot.press(bot.button('gamma task').callback_data);
  await bot.waitFor(() => bot.sent.some(s => /reserve account second hit its limit\. The task goes/.test(s)));
  await bot.waitFor(() => Object.values(bot.read().limitQueue.entries).some(e => e.status === 'waiting' && e.sub === 'first'));
  fs.writeFileSync(bot.limited, '');
  bot.press('lq:now');
  await bot.waitFor(() => bot.sent.some(s => /answer from first/.test(s)));
  assert.equal(bot.on('second').length, 1);
});

test('work parked for an account that became the reserve, and the leader sitting on it, continue on the ordinary one', { skip }, async (t) => {
  const until = Date.now() + 3600_000;
  const bot = await boot(t, { seed: home => {
    const task = { id: 1, jobKey: 'parked', chatId: 123, threadId: 0, projectKey: 'app', agentId: 'claude', workdir: path.join(home, 'projects/app'), explicitConvId: 'conv-parked', prompt: 'parked request' };
    return { jobs: { parked: { active: task, queued: [] } }, claudePool: { pins: { 'conv-parked': 'second' }, exhausted: { second: { until, at: Date.now() } }, cursor: 0 },
      limitQueue: { entries: { parked: { id: 'parked', jobKey: 'parked', taskId: 1, kind: 'task', status: 'waiting', priority: 1, at: Date.now(), chatId: 123, threadId: 0, projectKey: 'app', agentId: 'claude', sub: 'second', convId: 'conv-parked', until, readyAt: until } } } };
  } });
  await bot.waitFor(() => bot.sent.some(s => /answer from first/.test(s)));
  assert.equal(bot.on('second').length, 0);
  assert.match(bot.sent.join('\n'), /This session was on the Claude account second, which is the reserve/);
});

test('after a lone urgent run the next message is back on the ordinary account and knows the dialog', { skip }, async (t) => {
  const bot = await boot(t, { limitedAtStart: 'first' });
  bot.sendText('delta task', 1);
  await bot.waitFor(() => bot.button('delta task'));
  bot.press(bot.button('delta task').callback_data);
  await bot.waitFor(() => bot.sent.some(s => /answer from second/.test(s)) && !Object.keys(bot.read().jobs || {}).length);
  bot.sendText('epsilon task', 2);
  await bot.waitFor(() => Object.values(bot.read().limitQueue.entries).some(e => e.status === 'waiting' && e.sub === 'first'));
  assert.equal(bot.on('second').length, 1, 'the next one waits for the ordinary account');
  fs.writeFileSync(bot.limited, '');
  bot.press('lq:now');
  await bot.waitFor(() => bot.sent.some(s => /answer from first/.test(s)));
  const next = bot.on('first').at(-1);
  assert.equal(next.resume, null);
  assert.match(next.input, /epsilon task/);
  assert.match(next.input, /delta task/);
  assert.equal(bot.on('second').length, 1);
});

test('the owner switches new tasks to the reserve and back from the menu; what was waiting stays, one reminder, no switch of its own', { skip }, async (t) => {
  const bot = await boot(t, { limitedAtStart: 'first' });
  bot.sendText('/orchestrator on', 9);
  await bot.waitFor(() => bot.sent.some(s => /Orchestrator/.test(s)));
  bot.sendText('waiting task', 1);
  await bot.waitFor(() => bot.button('waiting task'));
  bot.press('orch:accounts');
  await bot.waitFor(() => bot.labelled(/New tasks \u2192 second/));
  assert.match(bot.sent.join('\n'), /Reserve account second/);
  assert.match(bot.sent.join('\n'), /Now: orchestrator on first, new tasks on first/);
  assert.match(bot.sent.join('\n'), /Waiting and old sessions stay/);
  await bot.click(/New tasks \u2192 second/);
  await bot.waitFor(() => bot.sent.some(s => /Now: orchestrator on first, new tasks on second/.test(s)));
  await bot.waitFor(() => bot.read().claudePool?.manual?.tasks);
  assert.equal(bot.on('second').length, 0, 'the switch starts nothing by itself');

  // The ordinary account is free again: one reminder, nothing moves back.
  fs.writeFileSync(bot.limited, '');
  bot.press('lq:now');
  await bot.waitFor(() => bot.sent.some(s => /answer from first/.test(s)) && !Object.keys(bot.read().jobs || {}).length);
  assert.equal(bot.on('second').length, 0, 'what was waiting never goes to the reserve');
  await bot.waitFor(() => bot.sent.some(s => /ordinary Claude account is free again/.test(s)), 40000);
  await delay(1500);
  assert.equal(bot.sent.filter(s => /ordinary Claude account is free again/.test(s)).length, 1);
  await bot.waitFor(() => bot.read().claudePool?.manual?.tasks);

  bot.sendText('/usage', 30);
  await bot.waitFor(() => bot.sent.some(s => /Reserve account second/.test(s) && /Switched by hand/.test(s) && /Main account: first/.test(s)));

  await bot.click(/Return to the ordinary account/);
  await bot.waitFor(() => !bot.read().claudePool?.manual);
});

test('the leader switched by hand runs on the reserve until the owner returns it', { skip }, async (t) => {
  const bot = await boot(t);
  bot.sendText('/orchestrator on', 9);
  await bot.waitFor(() => bot.sent.some(s => /Orchestrator/.test(s)));
  bot.sendText('/o one', 1);
  await bot.waitFor(() => bot.sent.some(s => /answer from first/.test(s)));
  bot.press('orch:accounts');
  await bot.click(/Orchestrator \u2192 second/);
  await bot.waitFor(() => bot.read().claudePool?.manual?.leader);
  bot.sendText('/o two', 2);
  await bot.waitFor(() => bot.on('second').length === 1 && !Object.keys(bot.read().jobs || {}).length);
  bot.sendText('/o three', 3);
  await bot.waitFor(() => bot.on('second').length === 2 && !Object.keys(bot.read().jobs || {}).length);
  assert.ok(bot.on('second')[1].resume, 'the reserve session goes on');
  bot.press('orch:accounts');
  await bot.click(/Orchestrator back to first/);
  await bot.waitFor(() => !bot.read().claudePool?.manual);
  bot.sendText('/o four', 4);
  await bot.waitFor(() => bot.on('first').some(r => r.input.includes('four')));
  assert.equal(bot.on('second').length, 2);
});

test('new tasks switched by hand start on the reserve; after the return the same dialog goes on at the ordinary account', { skip }, async (t) => {
  const bot = await boot(t);
  bot.sendText('/orchestrator on', 9);
  await bot.waitFor(() => bot.sent.some(s => /Orchestrator/.test(s)));
  bot.press('orch:accounts');
  await bot.click(/New tasks \u2192 second/);
  await bot.waitFor(() => bot.read().claudePool?.manual?.tasks);
  bot.sendText('zeta task', 1);
  await bot.waitFor(() => bot.on('second').length === 1 && !Object.keys(bot.read().jobs || {}).length);
  bot.sendText('eta task', 2);
  await bot.waitFor(() => bot.on('second').length === 2 && !Object.keys(bot.read().jobs || {}).length);
  assert.ok(bot.on('second')[1].resume, 'the reserve session goes on');
  bot.press('orch:accounts');
  await bot.click(/New tasks back to first/);
  await bot.waitFor(() => !bot.read().claudePool?.manual);
  bot.sendText('theta task', 3);
  await bot.waitFor(() => bot.on('first').some(r => r.input.includes('theta task')));
  assert.match(bot.on('first').at(-1).input, /eta task/);
  assert.equal(bot.on('second').length, 2);
});

for (const shift of [false, true]) test(`from an automatic turn${shift ? ' during a night shift' : ''}: a continuation of a reserve session and a new task of the orchestrator both go to the reserve`, { skip }, async (t) => {
  const bot = await boot(t, { env: { ORBIT_TZ: 'UTC' } });
  bot.sendText('/orchestrator on', 9);
  await bot.waitFor(() => bot.sent.some(s => /Orchestrator/.test(s)));
  bot.press('orch:accounts');
  await bot.click(/New tasks \u2192 second/);
  await bot.waitFor(() => bot.read().claudePool?.manual?.tasks);
  if (shift) { // no list of its own: only what the orchestrator delegates
    bot.sendText(`/orchestrator shift ${new Date(Date.now() + 5 * 3600_000).toISOString().slice(11, 16)} 1`, 8);
    await bot.waitFor(() => bot.read().orchestra.shift && !bot.read().orchestra.shift.endedAt);
  }
  const order = { action: 'delegate', project: 'app', agent: 'claude', text: 'FENCE-TASK', heavy: false };
  bot.sendText(`/o CALL-1 ${Buffer.from(JSON.stringify(order)).toString('base64')} END`, 1);
  // The leader's own turns carry these words too: a worker run is one on a delegated prompt.
  const worker = word => bot.runs().filter(r => r.input.includes(word) && !r.input.includes('CALL-'));
  await bot.waitFor(() => worker('FOLLOWUP-WORD').length && worker('GATE-TASK').length, 40000).catch(e => { throw new Error(JSON.stringify(bot.calls()) + '\n' + e.message.slice(0, 200)); });
  const [first] = worker('FENCE-TASK'), [next] = worker('FOLLOWUP-WORD'), [fresh] = worker('GATE-TASK');
  assert.equal(first.account, 'second');
  assert.equal(next.account, 'second', `the session stays on the reserve: ${bot.calls()}`);
  assert.ok(next.resume, 'in the same session');
  // Both were sent by the orchestrator's turn that the worker's report woke, not by a turn of the owner.
  assert.equal(fresh.account, 'second', 'a new task of the orchestrator goes to the reserve while the switch is on');
  assert.doesNotMatch(bot.sent.join('\n'), /This session was on/);
  if (shift) assert.ok(!bot.read().orchestra.shift.endedAt, 'the shift was on all along');
});

const parked = (home, key, extra) => ({ active: { id: extra.id, jobKey: key, chatId: 123, threadId: 0, projectKey: 'app', agentId: 'claude', workdir: path.join(home, 'projects/app'), quiet: true, ...extra }, queued: [] });

test('under the switch a timer goes on at the reserve, waiting work and a new session do not', async (t) => {
  // The switch and the pins as the previous version saved them.
  const bot = await boot(t, { seed: home => ({
    jobs: { held: parked(home, 'held', { id: 1, prompt: 'held request', explicitConvId: 'conv-held' }),
      waited: parked(home, 'waited', { id: 2, prompt: 'waited request', explicitConvId: 'conv-waited', waited: true }),
      fresh: parked(home, 'fresh', { id: 3, prompt: 'fresh request' }),
      listed: parked(home, 'listed', { id: 4, prompt: 'listed request', explicitConvId: 'conv-listed', orchestra: { backlogRun: 'r1' } }) },
    claudePool: { pins: { 'conv-held': 'second', 'conv-waited': 'second', 'conv-listed': 'second' }, exhausted: {}, cursor: 0, manual: { tasks: true } } }) });
  await bot.waitFor(() => ['held', 'waited', 'fresh'].every(w => bot.runs().some(r => r.input.includes(w + ' request'))));
  const of = word => bot.runs().find(r => r.input.includes(word)).account;
  assert.equal(of('held request'), 'second');
  assert.equal(of('waited request'), 'first');
  assert.equal(of('fresh request'), 'first');
  assert.equal(bot.on('second').length, 1);
});

test('the note about leaving the reserve names the project, the task and the wait for the main account', async (t) => {
  const until = Date.now() + 3600_000;
  const bot = await boot(t, { seed: home => ({ jobs: { held: parked(home, 'held', { id: 1, prompt: 'held request', displayTitle: 'Veteran cave', explicitConvId: 'conv-held' }) },
    claudePool: { pins: { 'conv-held': 'second' }, exhausted: { first: { until, at: Date.now() } }, cursor: 0 } }) });
  await bot.waitFor(() => bot.sent.some(s => /This session was on/.test(s)));
  const note = JSON.parse(bot.sent.find(s => /This session was on/.test(s))).text;
  assert.match(note, /app, task "Veteran cave"/);
  assert.match(note, /main account is at its limit, reset .+: the task waits/);
  assert.equal(bot.on('second').length, 0);
});


const call = (n, x) => `CALL-${n} ${Buffer.from(JSON.stringify(x)).toString('base64')} END`;
const worker = (bot, word) => bot.runs().filter(r => r.input.includes(word) && !r.input.includes('CALL-') && !r.input.includes('RELAY-'));
const idle = bot => !Object.keys(bot.read().jobs || {}).length;
const reading = (week, five = 0.1) => ({ sub: 'first', at: Date.now(), fiveHour: { used: five, resetsAt: Date.now() + 3600_000, at: Date.now() }, week: { used: week, resetsAt: Date.now() + 3 * 3600_000, at: Date.now() } });
const waitingOf = bot => Object.values(bot.read().limitQueue?.entries || {}).filter(e => e.status === 'waiting');
const on = { tasks: true };

test('after a restart the switch holds: an interrupted task of the orchestrator and a reserve session stay on the reserve', { skip }, async (t) => {
  const bot = await boot(t, { seed: home => ({
    jobs: { again: parked(home, 'again', { id: 1, prompt: 'resumed request', explicitConvId: 'conv-again', quiet: false }) },
    claudePool: { pins: { 'conv-again': 'second' }, exhausted: {}, cursor: 0, manual: on } }) });
  await bot.waitFor(() => bot.on('second').length === 1 && idle(bot));
  assert.equal(bot.on('second')[0].resume, 'conv-again');
  assert.equal(bot.read().claudePool.manual.tasks, true);
});

test('switching off while a task runs on the reserve: it finishes there, the next message goes to the ordinary account', { skip }, async (t) => {
  const bot = await boot(t);
  bot.sendText('/orchestrator on', 9);
  await bot.waitFor(() => bot.sent.some(s => /Orchestrator/.test(s)));
  bot.press('orch:accounts');
  await bot.click(/New tasks \u2192 second/);
  await bot.waitFor(() => bot.read().claudePool?.manual?.tasks);
  bot.sendText('SLOW-TASK one', 1);
  await bot.waitFor(() => bot.on('second').length === 1);
  bot.press('lq:primary');
  await bot.waitFor(() => !bot.read().claudePool?.manual);
  fs.writeFileSync(path.join(bot.home, 'go'), '');
  await bot.waitFor(() => bot.sent.some(s => /answer from second/.test(s)) && idle(bot));
  bot.sendText('two', 2);
  await bot.waitFor(() => bot.on('first').some(r => r.input.includes('two')));
  assert.equal(bot.on('second').length, 1);
});

test('the margin: with 3% left nothing is started on the ordinary account, the orchestrator still works there; switching off releases', { skip }, async (t) => {
  const bot = await boot(t, { seed: home => ({
    jobs: { kept: parked(home, 'kept', { id: 1, prompt: 'kept request', explicitConvId: 'conv-kept' }) },
    limitQueue: { usageBySub: { first: reading(0.97) } },
    claudePool: { pins: { 'conv-kept': 'first' }, exhausted: {}, cursor: 0, manual: on } }) });
  await bot.waitFor(() => waitingOf(bot).some(e => e.source === 'floor' && e.sub === 'first'));
  bot.sendText('/orchestrator on', 9);
  await bot.waitFor(() => bot.sent.some(s => /Orchestrator/.test(s)));
  bot.sendText('/o hello', 2);
  await bot.waitFor(() => bot.on('first').some(r => r.input.includes('hello')));
  bot.sendText('brand new task', 3);
  await bot.waitFor(() => bot.on('second').some(r => r.input.includes('brand new task')));
  bot.press('lq:now');
  await delay(1500);
  assert.equal(bot.on('first').filter(r => r.input.includes('kept request')).length, 0, '"Continue now" does not spend the margin');
  assert.match(bot.sent.join('\n'), /kept for the orchestrator/);
  bot.press('lq:primary');
  await bot.waitFor(() => bot.on('first').some(r => r.input.includes('kept request')));
  assert.equal(bot.on('first').find(r => r.input.includes('kept request')).resume, 'conv-kept');
});

for (const [name, env, week, held] of [['4% left is not the margin yet', {}, 0.96, false], ['the margin is one setting', { CLAUDE_SUB_FLOOR_PCT: '5' }, 0.96, true], ['0 turns the margin off', { CLAUDE_SUB_FLOOR_PCT: '0' }, 0.99, false]]) {
  test(name, { skip }, async (t) => {
    const bot = await boot(t, { env, seed: home => ({
      jobs: { kept: parked(home, 'kept', { id: 1, prompt: 'kept request', explicitConvId: 'conv-kept' }) },
      limitQueue: { usageBySub: { first: reading(week) } },
      claudePool: { pins: { 'conv-kept': 'first' }, exhausted: {}, cursor: 0, manual: on } }) });
    await bot.waitFor(() => (held ? waitingOf(bot).some(e => e.source === 'floor') : bot.on('first').length === 1));
    assert.equal(bot.on('first').length, held ? 0 : 1);
  });
}

test('without the switch the margin does not apply', { skip }, async (t) => {
  const bot = await boot(t, { seed: home => ({ jobs: { kept: parked(home, 'kept', { id: 1, prompt: 'kept request' }) }, limitQueue: { usageBySub: { first: reading(0.99, 0.99) } } }) });
  await bot.waitFor(() => bot.on('first').length === 1);
});

const notices = bot => bot.sent.filter(s => /reserve account second is at its limit until/.test(s)).length;

test('the reserve is at its limit under the switch: its session and a new task wait, one message, nothing moves', { skip }, async (t) => {
  const until = Date.now() + 2 * 3600_000;
  const bot = await boot(t, { seed: home => ({
    jobs: { a: parked(home, 'a', { id: 1, prompt: 'alpha request', explicitConvId: 'conv-alpha' }), b: parked(home, 'b', { id: 2, prompt: 'beta request', quiet: false }) },
    claudePool: { pins: { 'conv-alpha': 'second' }, exhausted: { second: { until, at: Date.now() } }, cursor: 0, manual: on } }) });
  await bot.waitFor(() => waitingOf(bot).filter(e => e.source === 'reserve').length === 2);
  bot.press('lq:now');
  await delay(1500);
  assert.equal(bot.runs().length, 0);
  assert.equal(notices(bot), 1);
  assert.ok(bot.labelled(/Move to the ordinary account/));
  assert.ok(bot.read().claudePool.manual.told >= until, 'remembered across restarts');
  assert.doesNotMatch(bot.sent.join('\n'), /This session was on/);
});

test('"Move to the ordinary account" moves what waits and nothing else; the switch stays on', { skip }, async (t) => {
  const until = Date.now() + 2 * 3600_000;
  const bot = await boot(t, { seed: home => ({ jobs: { a: parked(home, 'a', { id: 1, prompt: 'alpha request', explicitConvId: 'conv-alpha' }) },
    claudePool: { pins: { 'conv-alpha': 'second' }, exhausted: { second: { until, at: Date.now() } }, cursor: 0, manual: on } }) });
  await bot.waitFor(() => bot.labelled(/Move to the ordinary account/));
  bot.other('lq:spill');
  await delay(1000);
  assert.equal(bot.runs().length, 0, 'a stranger moves nothing');
  await bot.click(/Move to the ordinary account/);
  await bot.waitFor(() => bot.on('first').length === 1 && idle(bot));
  assert.match(bot.on('first')[0].input, /alpha request/);
  assert.equal(bot.read().claudePool.manual.tasks, true);
});

test('what waited for the reserve goes on there, in the same session, after its reset', { skip }, async (t) => {
  const bot = await boot(t, { seed: home => ({ jobs: { a: parked(home, 'a', { id: 1, prompt: 'alpha request', explicitConvId: 'conv-alpha' }) },
    claudePool: { pins: { 'conv-alpha': 'second' }, exhausted: { second: { until: Date.now() + 8000, at: Date.now() } }, cursor: 0, manual: on } }) });
  await bot.waitFor(() => waitingOf(bot).length === 1);
  await bot.waitFor(() => bot.on('second').length === 1, 60000);
  assert.equal(bot.on('second')[0].resume, 'conv-alpha');
  assert.equal(bot.on('first').length, 0);
});

test('a run cut off by the limit of the reserve waits there with its session', { skip }, async (t) => {
  const bot = await boot(t, { limitedAtStart: 'second', seed: () => ({ claudePool: { pins: {}, exhausted: {}, cursor: 0, manual: on } }) });
  bot.sendText('gamma task', 1);
  await bot.waitFor(() => waitingOf(bot).some(e => e.source === 'reserve' && e.sub === 'second' && e.convId));
  await delay(1500);
  assert.equal(bot.on('first').length, 0);
  assert.equal(notices(bot), 1);
});

test('only the owner switches: another sender, a worker and an automatic turn change nothing', { skip }, async (t) => {
  const bot = await boot(t);
  bot.sendText('/orchestrator on', 9);
  await bot.waitFor(() => bot.sent.some(s => /Orchestrator/.test(s)));
  bot.press('orch:accounts');
  await bot.waitFor(() => bot.labelled(/New tasks \u2192 second/));
  const data = bot.labelled(/New tasks \u2192 second/).callback_data;
  bot.other(data);
  bot.other(null, '/orchestrator account tasks reserve');
  const ask = call(2, { action: 'account', scope: 'tasks', account: 'reserve' });
  bot.sendText(`/o ${call(1, { action: 'delegate', project: 'app', agent: 'claude', text: `RELAY-${Buffer.from(ask).toString('base64')}-RELAY`, heavy: false })}`, 1);
  await bot.waitFor(() => bot.calls().length === 2, 40000);
  assert.match(bot.calls()[1], /only on the owner/);
  assert.equal(bot.read().claudePool?.manual, undefined);
  assert.equal(bot.on('second').length, 0);
});

test('a loop pass is put off while only the margin is left, and starts when the owner switches back', { skip }, async (t) => {
  const bot = await boot(t, { seed: home => ({
    loops: { again: { chatId: 123, threadId: 0, projectKey: 'app', agentId: 'claude', workdir: path.join(home, 'projects/app'), convId: null, goal: 'LOOP-GOAL', revision: 1, runCount: 0, nextAt: 0 } },
    limitQueue: { usageBySub: { first: reading(0.98) } },
    claudePool: { pins: {}, exhausted: { second: { until: Date.now() + 3600_000, at: Date.now() } }, cursor: 0, manual: on } }) });
  await bot.waitFor(() => bot.read().loops?.again?.floorWait);
  assert.equal(bot.runs().length, 0);
  bot.press('lq:primary');
  await bot.waitFor(() => bot.on('first').some(r => r.input.includes('LOOP-GOAL')));
});

test('the account window shows both accounts, main first; /usage keeps the main account above and adds only the reserve', { skip }, async (t) => {
  const window = used => ({ used, resetsAt: Date.now() + 3600_000, at: Date.now() - 60_000 });
  // The reserve has the newest reading of all: the figures above must still be those of the main account.
  const bot = await boot(t, { seed: () => ({ limitQueue: {
    usage: { sub: 'second', at: Date.now(), fiveHour: window(0.7), week: window(0.7) },
    usageBySub: { first: { sub: 'first', at: Date.now() - 60_000, fiveHour: window(0.25), week: window(0.5) },
      second: { sub: 'second', at: Date.now(), fiveHour: window(0.7), week: window(0.7) } } } }) });
  bot.sendText('/orchestrator on', 1);
  await bot.waitFor(() => bot.sent.some(s => /Orchestrator/.test(s)));
  bot.sendText('/orchestrator', 2);
  await bot.click(/Claude account/);
  await bot.waitFor(() => bot.sent.some(s => /Now: orchestrator on first/.test(s)));
  const page = JSON.parse(bot.sent.find(s => /Now: orchestrator on first/.test(s))).text;
  assert.match(page, /Main account first, left: 5 hours 75% \([^)]+\); week 50% [^\n]+\nReserve account second, left: 5 hours 30% \([^)]+\); week 30% /);

  bot.sendText('/usage', 3);
  await bot.waitFor(() => bot.sent.some(s => /Claude subscription/.test(s)));
  const report = JSON.parse(bot.sent.find(s => /Claude subscription/.test(s))).text;
  assert.match(report, /75% remaining/);
  assert.match(report, /Main account: first \(the figures above\)\.\nReserve account second, left: 5 hours 30%/);
  assert.doesNotMatch(report, /Main account first, left/);
});

test('one Claude account: no account window button and no account lines', { skip }, async (t) => {
  const bot = await boot(t, { env: { CLAUDE_SUBSCRIPTIONS: 'first', CLAUDE_SUB_RESERVE: '' } });
  bot.sendText('/orchestrator on', 1);
  await bot.waitFor(() => bot.sent.some(s => /Orchestrator/.test(s)));
  bot.sendText('/orchestrator', 2);
  bot.sendText('/usage', 3);
  await bot.waitFor(() => bot.sent.some(s => /Claude subscription/.test(s)));
  assert.doesNotMatch(bot.sent.join('\n'), /Claude account"|Main account|Reserve account/);
});

test('the subscription window in the orchestrator prompt is the main account, even when the reserve was read last', { skip }, async (t) => {
  const window = used => ({ used, resetsAt: Date.now() + 3600_000, at: Date.now() - 60_000 });
  const bot = await boot(t, { seed: () => ({ limitQueue: {
    usage: { sub: 'second', at: Date.now(), fiveHour: window(0.31), week: window(0.31) },
    usageBySub: { first: { sub: 'first', at: Date.now() - 60_000, fiveHour: window(0.2), week: window(0.2) },
      second: { sub: 'second', at: Date.now(), fiveHour: window(0.31), week: window(0.31) } } } }) });
  const prompt = async (text, id) => {
    bot.sendText(`/o ${text}`, id);
    await bot.waitFor(() => bot.runs().some(r => r.input.includes(text)));
    return bot.runs().find(r => r.input.includes(text)).input;
  };
  bot.sendText('/orchestrator on', 1);
  await bot.waitFor(() => bot.sent.some(s => /Orchestrator/.test(s)));
  const plain = await prompt('how much is left in the subscription window', 2);
  assert.match(plain, /Subscription window \(data[^\n]*week: 20% used/);
  assert.doesNotMatch(plain, /31% used|switched to the reserve/);
  await bot.waitFor(() => !Object.keys(bot.read().jobs || {}).length);

  bot.sendText('/orchestrator', 3);
  await bot.click(/Claude account/);
  await bot.click(/New tasks/);
  await bot.waitFor(() => bot.sent.some(s => /new tasks on second/.test(s)));
  const switched = await prompt('and the subscription window now', 4);
  assert.match(switched, /Subscription window \(data[^\n]*week: 20% used/);
  assert.match(switched, /New tasks are switched to the reserve\. Reserve account second, left: 5 hours 69%/);
});
