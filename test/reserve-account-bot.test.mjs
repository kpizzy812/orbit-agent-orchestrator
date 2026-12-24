import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
  fs.mkdirSync(dir, { recursive: true });
  const runsFile = path.join(home, 'claude.runs');
  const limited = path.join(home, 'limited');
  const cli = path.join(home, 'claude-cli.mjs');
  // The account is the config folder; an account listed in `limited` fails with the limit text.
  fs.writeFileSync(cli, `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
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
console.log(JSON.stringify({ type: 'result', is_error: off, result: off ? "You've hit your 5-hour limit · resets 11:59pm (UTC)" : 'answer from ' + account, session_id }));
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
  const runs = () => (fs.existsSync(runsFile) ? fs.readFileSync(runsFile, 'utf8').trim().split('\n').map(JSON.parse) : []);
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

  return { sendText, press, click, labelled, runs, sent, waitFor, read, button, limited, on: id => runs().filter(r => r.account === id) };
}

test('the reserve account: nothing goes there by itself; the button sends one task, the next ones stay on the ordinary account', { skip }, async (t) => {
  const reading = { used: 0.4, resetsAt: Date.now() + 3600_000, at: Date.now() };
  const bot = await boot(t, { limitedAtStart: 'first', seed: () => ({ limitQueue: { usageBySub: { second: { sub: 'second', at: Date.now(), fiveHour: reading, week: { ...reading, used: 0.1 } } } } }) });
  bot.sendText('alpha task', 1);
  await bot.waitFor(() => bot.button('alpha task'));
  assert.match(bot.sent.join('\n'), /Reserve account second, left: 5 hours 60%, week 90%/, 'what is left is shown before the press');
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
