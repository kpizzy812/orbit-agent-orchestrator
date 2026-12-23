// The night shift through a real bot process with a fake Claude CLI: account `first` is the ordinary one, `second` the reserve.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

async function boot(t, { limited = '', slow = '', items = ['alpha'] } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-shift-')), dir = path.join(home, 'data'), repo = path.join(home, 'projects/app');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(dir, { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', ...args], { stdio: 'pipe' });
  git('init', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a');
  git('add', '.');
  git('commit', '-m', 'Initial');
  const file = name => path.join(home, name), runsFile = file('runs');
  fs.writeFileSync(file('limited'), limited);
  fs.writeFileSync(file('slow'), slow);
  fs.writeFileSync(file('admin.env'), '');
  const cli = file('claude-cli.mjs');
  fs.writeFileSync(cli, `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2), has = (file, x) => fs.readFileSync(path.join(${JSON.stringify(home)}, file), 'utf8').includes(x);
let stdin = '';
process.stdin.on('data', c => { stdin += c; });
await new Promise(r => { process.stdin.on('end', r); setTimeout(r, 700); });
const account = path.basename(process.env.CLAUDE_CONFIG_DIR || 'ambient');
const session_id = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : 'conv-' + account + '-' + process.pid;
fs.appendFileSync(${JSON.stringify(runsFile)}, JSON.stringify({ account, cwd: process.cwd(), input: stdin + args.join(' ') }) + '\\n');
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id }));
if (has('slow', account)) await new Promise(r => setTimeout(r, 60000));
const off = has('limited', account);
console.log(JSON.stringify({ type: 'result', is_error: off, result: off ? "You've hit your 5-hour limit · resets 11:59pm (UTC)" : 'answer from ' + account, session_id }));
process.exit(off ? 1 : 0);
`, { mode: 0o700 });
  const at = Date.now();
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ currentProject: 'app', currentAgent: 'claude', onboarding: { step: 'done' },
    orchestra: { enabled: true, chatId: 123, threadId: 0, agent: 'claude', generation: 'g1', peers: 'off', events: [], audit: [], meetings: [], spend: [], delivered: [],
      autonomy: { planAt: at + 86_400_000, decisions: [], items: items.map((title, i) => ({ id: `item-${i}`, project: 'app', status: 'todo', triage: 'accepted', title: `Task ${title}`, brief: `Improve ${title} locally`, agent: 'claude', impact: 5 - i, dependsOn: [], createdAt: at + i, updatedAt: at })) } } }));
  const child = spawn(process.execPath, [path.resolve('src/bot/bot.mjs')], { cwd: home, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    env: { HOME: home, PATH: process.env.PATH, OWNER_ID: '123', PROJECTS_DIR: path.join(home, 'projects'), CLAUDE_BIN: cli, DEFAULT_AGENT: 'claude', ORBIT_LANG: 'en', ORBIT_TZ: 'UTC', AGY_WORKER_MODE: '1', AGY_ADMIN_MODE: '1',
      AGY_BOT_DATA_DIR: dir, AGY_ADMIN_ENV_FILE: file('admin.env'), CLAUDE_SUBSCRIPTIONS: 'first,second', CLAUDE_SUB_RESERVE: 'second', CLAUDE_SUB_FIRST_CONFIG_DIR: file('first'), CLAUDE_SUB_SECOND_CONFIG_DIR: file('second'),
      ORBIT_SHIFT_MIN_FREE_MEM_GB: '0', ORBIT_DISK_MIN_FREE_GB: '0' } });
  t.after(async () => {
    if (child.exitCode === null) await new Promise(resolve => { child.once('exit', resolve); child.kill(); });
    fs.rmSync(home, { recursive: true, force: true });
  });
  let errors = '';
  const sent = [];
  child.stderr.on('data', c => { errors += c; });
  child.on('message', m => {
    if (m.type !== 'request') return;
    if (['sendMessage', 'sendRichMessage', 'editMessageText', 'sendPhoto'].includes(m.method)) sent.push(m.payload);
    child.send({ type: 'response', id: m.id, result: { ok: true, result: { message_id: m.id } } });
  });
  const runs = () => (fs.existsSync(runsFile) ? fs.readFileSync(runsFile, 'utf8').trim().split('\n').map(JSON.parse) : []);
  const read = () => JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  const waitFor = async (fn, what, ms = 25000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { try { if (fn()) return; } catch {} await delay(50); }
    throw new Error(`Timed out: ${what}\n${errors.slice(-2500)}\nruns: ${runs().map(r => r.account)}\nitems: ${JSON.stringify(read().orchestra.autonomy.items.map(x => [x.title, x.status, x.result?.status]))}\nshift: ${JSON.stringify(read().orchestra.shift)}\nsent: ${sent.map(p => p.text).join('\n--\n').slice(-2500)}`);
  };
  const labelled = label => sent.flatMap(p => p.reply_markup?.inline_keyboard?.flat() || []).filter(b => label.test(b.text)).at(-1);
  let n = 0;
  const say = (text, from = 123) => child.send({ type: 'update', update: { message: { chat: { id: 123, type: 'private' }, from: { id: from }, text, message_id: ++n } } });
  const press = (data, from = 123) => child.send({ type: 'update', update: { callback_query: { id: `cb${++n}`, from: { id: from }, data, message: { chat: { id: 123, type: 'private' }, message_id: 500 } } } });
  const click = async label => { await waitFor(() => labelled(label), `button ${label}`); press(labelled(label).callback_data); };
  const clock = hours => new Date(Date.now() + hours * 3_600_000).toISOString().slice(11, 16);
  return { say, press, click, labelled, runs, read, sent, waitFor, clock, file, home, on: id => runs().filter(r => r.account === id), text: () => sent.map(p => p.text || '').join('\n') };
}

test('without the permission a limited shift waits; with it the shift task goes to the reserve, an ordinary message does not', async t => {
  const bot = await boot(t, { limited: 'first' });
  bot.say(`/orchestrator shift ${bot.clock(5)} 1`);
  await bot.waitFor(() => Object.values(bot.read().limitQueue?.entries || {}).some(e => e.status === 'waiting' && e.sub === 'first'), 'the task waits for its limit');
  await delay(1500);
  assert.equal(bot.on('second').length, 0, 'the shift alone never uses the reserve');
  assert.match(bot.text(), /The reserve account second is not used by the shift/);

  bot.say(`/orchestrator shift both ${bot.clock(3)}`);
  await bot.waitFor(() => bot.on('second').length === 1, 'the waiting task of the shift moves');
  assert.match(bot.on('second')[0].input, /Task alpha/);
  assert.notEqual(bot.on('second')[0].cwd, path.join(bot.home, 'projects/app'), 'in its own working copy');
  await bot.waitFor(() => bot.read().orchestra.shift.runs.second === 1, 'the summary counts the account');

  bot.say('an ordinary question');
  await bot.waitFor(() => Object.values(bot.read().limitQueue.entries).some(e => e.status === 'waiting' && /ordinary/.test(e.title)), 'the ordinary message waits');
  await delay(1000);
  assert.equal(bot.on('second').length, 1);
});

test('taking the permission back stops the reserve run and continues the task on the ordinary account in the same folder', async t => {
  const bot = await boot(t, { limited: 'first', slow: 'second' });
  bot.say(`/orchestrator shift ${bot.clock(5)} 1`);
  await bot.waitFor(() => Object.values(bot.read().limitQueue?.entries || {}).some(e => e.status === 'waiting'), 'the first try hit the limit');
  bot.say(`/orchestrator shift both ${bot.clock(3)}`);
  await bot.waitFor(() => bot.on('second').length === 1, 'on the reserve');
  fs.writeFileSync(bot.file('limited'), '');
  bot.say('/orchestrator shift both off');
  // The ordinary account is still marked as limited; the owner's "now" button lets it try again.
  await bot.waitFor(() => Object.values(bot.read().limitQueue.entries).some(e => e.status === 'waiting' && e.sub === 'first'), 'back in the queue of the ordinary account');
  assert.equal(bot.read().claudePool.grant, undefined);
  bot.press('lq:now');
  // The probe of the limit also runs the CLI, in the data folder: only the runs in a working copy are the task.
  const work = () => bot.on('first').filter(r => r.cwd !== path.join(bot.home, 'data'));
  await bot.waitFor(() => work().length === 2, 'continued on the ordinary account');
  assert.equal(work()[1].cwd, bot.on('second')[0].cwd);
  assert.equal(bot.on('second').length, 1);
  await bot.waitFor(() => bot.read().orchestra.autonomy.items[0].status === 'blocked', 'the result arrives (the fake one has no evidence)');
});

test('a stranger can press nothing; the owner starts, sees and ends the shift with buttons and gets one summary', async t => {
  const bot = await boot(t, { items: [] });
  bot.say('/orchestrator');
  await bot.waitFor(() => bot.labelled(/🌙 Night shift/), 'the menu');
  bot.press(bot.labelled(/🌙 Night shift/).callback_data, 666);
  bot.say(`/orchestrator shift both ${bot.clock(3)}`, 666);
  await delay(700);
  assert.equal(bot.read().claudePool?.grant, undefined);
  await bot.click(/🌙 Night shift/);
  await bot.click(/^\+$/);
  await bot.waitFor(() => bot.labelled(/Sessions: 4/), 'four sessions');
  await bot.click(/Start the shift/);
  await bot.waitFor(() => bot.read().orchestra.shift?.floor === 4 && /The shift is set/.test(bot.text()), 'started');
  await bot.click(/Use both accounts until/);
  await bot.waitFor(() => bot.read().claudePool.grant?.account === 'second', 'the permission is stored');
  await bot.waitFor(() => bot.labelled(/Take second back/), 'and can be taken back');
  await bot.click(/End the shift/);
  await bot.waitFor(() => /Night shift \d\d:\d\d–\d\d:\d\d/.test(bot.text()), 'the summary');
  assert.equal(bot.read().claudePool.grant, undefined, 'the end of the shift closes the reserve');
  assert.match(bot.text(), /No task was started/);
});
