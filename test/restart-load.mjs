// A restart of a busy bot: many delegated tasks running, a queue behind one of them, heavy tasks waiting for a slot and
// an approval waiting for its button. Nothing is lost and nothing runs twice - after a crash, after a graceful restart and
// when every session hits the limit at once. A real bot process with a stand-in Claude CLI.
// Takes several minutes, so it is not part of `npm test`: run `node --test test/restart-load.mjs` before a release.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

const WORKERS = 12, HEAVY = 4, SLOTS = 2, QUEUED = 3;
const range = (from, count) => Array.from({ length: count }, (_, i) => from + i);
const light = range(1, WORKERS), heavy = range(21, HEAVY), own = range(90, 1 + QUEUED), APPROVED = 50;

async function boot(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'load-')), dir = path.join(home, 'data'), repo = path.join(home, 'projects/app');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(dir, { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', ...args], { stdio: 'pipe' });
  git('init', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a');
  git('add', '.');
  git('commit', '-m', 'Initial');
  const file = name => path.join(home, name);
  fs.writeFileSync(file('mode'), 'hold');
  fs.writeFileSync(file('admin.env'), '');
  const cli = file('cli.mjs');
  fs.writeFileSync(cli, `#!/usr/bin/env node
import fs from 'node:fs';
import net from 'node:net';
const args = process.argv.slice(2), probe = args.includes('--no-session-persistence');
let stdin = '';
process.stdin.on('data', c => { stdin += c; });
if (!probe) await new Promise(r => { process.stdin.on('data', () => setTimeout(r, 100)); process.stdin.on('end', r); setTimeout(r, 1500); });
const input = stdin + args.join(' '), mode = () => fs.readFileSync(${JSON.stringify(file('mode'))}, 'utf8');
const session_id = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : 'conv-' + process.pid;
const out = x => console.log(JSON.stringify(x));
const call = [...input.matchAll(/CALL-(\\d+) ([A-Za-z0-9+\\/=]+) END/g)].at(-1);
// The turn's own prompt ends the message: the orchestrator also sees these words, in session titles and reports.
const mark = call ? null : /TASKMARK-(\\d+)- (?:paint the fence|my own work)"\\}\\}/.exec(stdin)?.[1] ?? (/ask for confirmation again\\."\\}\\}/.test(stdin) ? 'resume' : null);
if (!probe) fs.appendFileSync(${JSON.stringify(file('runs'))}, JSON.stringify({ pid: process.pid, mark: mark === null ? null : mark, session_id, resume: args.includes('--resume'), input }) + '\\n');
out({ type: 'system', subtype: 'init', session_id });
if (call && !fs.existsSync(${JSON.stringify(file('called-'))} + call[1])) {
  fs.writeFileSync(${JSON.stringify(file('called-'))} + call[1], '');
  const answer = await new Promise(done => { let text = ''; const c = net.connect(process.env.AGY_FILE_SOCKET, () => c.end(JSON.stringify({ token: process.env.AGY_FILE_TOKEN, orchestra: JSON.parse(Buffer.from(call[2], 'base64').toString()) }))); c.on('data', x => { text += x; }); c.on('end', () => done(text)); c.on('error', e => done(e.message)); });
  fs.appendFileSync(${JSON.stringify(file('calls'))}, answer.replace(/\\n/g, ' ') + '\\n');
}
if (mark !== null) while (mode() === 'hold') await new Promise(r => setTimeout(r, 100));
const limited = mode() === 'limit' && (mark !== null || probe);
const raw = "You've hit your 5-hour limit \\u00b7 resets 11:59pm (UTC)";
out({ type: 'result', is_error: limited, result: limited ? raw : mark === null ? 'noted' : 'finished ' + mark, session_id });
process.exit(limited ? 1 : 0);
`, { mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ currentProject: 'app', currentAgent: 'claude', onboarding: { step: 'done' },
    orchestra: { enabled: true, chatId: 123, threadId: 0, agent: 'claude', generation: 'g1', peers: 'off', events: [], audit: [], meetings: [], spend: [], delivered: [] } }));
  let child, errors = '';
  const sent = [];
  const start = () => {
    child = spawn(process.execPath, [path.resolve('src/bot/bot.mjs')], { cwd: home, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      env: { HOME: home, PATH: process.env.PATH, TMPDIR: os.tmpdir(), OWNER_ID: '123', PROJECTS_DIR: path.join(home, 'projects'), CLAUDE_BIN: cli, DEFAULT_AGENT: 'claude', ORBIT_LANG: 'en', ORBIT_TZ: 'UTC',
        AGY_WORKER_MODE: '1', AGY_ADMIN_MODE: '1', AGY_BOT_DATA_DIR: dir, AGY_ADMIN_ENV_FILE: file('admin.env'), ORBIT_MAX_HEAVY: String(SLOTS), ORBIT_DISK_MIN_FREE_GB: '0',
        AGY_DRAIN_TIMEOUT_MS: '0', USAGE_PLAN: 'off' } });
    child.stderr.on('data', c => { errors = (errors + c).slice(-4000); });
    child.on('message', m => {
      if (m.type !== 'request') return;
      if (['sendMessage', 'sendRichMessage', 'editMessageText'].includes(m.method)) sent.push({ method: m.method, ...m.payload });
      child.send({ type: 'response', id: m.id, result: { ok: true, result: { message_id: m.id, ...(m.method === 'createForumTopic' ? { message_thread_id: 1000 + m.id, name: m.payload.name } : {}) } } });
    });
  };
  const lines = name => fs.existsSync(file(name)) ? fs.readFileSync(file(name), 'utf8').trim().split('\n').filter(Boolean) : [];
  const runs = () => lines('runs').map(x => { try { return JSON.parse(x); } catch { return {}; } });
  const killRuns = () => { for (const { pid } of runs()) try { process.kill(pid, 'SIGKILL'); } catch {} };
  const read = () => JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  const waitFor = async (fn, what, ms = 300000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { try { if (fn()) return; } catch {} await delay(100); }
    const s = read();
    throw new Error(`Timed out: ${what}\n${errors}\nruns: ${runs().map(r => r.mark)}\njobs: ${Object.keys(s.jobs)}\nheavy: ${s.orchestra.heavyQueue?.length} outbox: ${s.orchestra.outbox?.length}\ncalls: ${lines('calls').slice(-3)}`);
  };
  const exited = () => new Promise(resolve => { if (child.exitCode !== null || child.signalCode !== null) resolve(); else child.once('exit', resolve); });
  start();
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await exited(); }
    killRuns();
    fs.copyFileSync(file('runs'), '/tmp/r24-runs-' + t.name.slice(0, 5));
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  let n = 0;
  const message = (chat, text, extra = {}) => child.send({ type: 'update', update: { message: { chat, from: { id: 123 }, text, message_id: ++n, ...extra } } });
  const direct = text => message({ id: 123, type: 'private' }, text);
  const press = data => child.send({ type: 'update', update: { callback_query: { id: `cb${++n}`, from: { id: 123 }, data, message: { chat: { id: 123, type: 'private' }, message_id: 500 } } } });
  return { read, runs, lines, sent, waitFor, direct, press, mode: x => fs.writeFileSync(file('mode'), x),
    of: mark => runs().filter(r => r.mark === String(mark)),
    crash: async () => { child.kill('SIGKILL'); await exited(); killRuns(); },
    restart: async () => { child.send({ type: 'drain' }); await exited(); killRuns(); },
    start };
}

async function load(t) {
  const bot = await boot(t);
  let call = 0;
  const delegate = async (mark, extra = {}) => {
    const args = { action: 'delegate', project: 'app', agent: 'claude', text: `TASKMARK-${mark}- paint the fence`, heavy: false, ...extra };
    bot.direct(`/o CALL-${++call} ${Buffer.from(JSON.stringify(args)).toString('base64')} END`);
    await bot.waitFor(() => bot.lines('calls').length === call, `delegate ${mark}`);
    assert.match(bot.lines('calls').at(-1), /"ok":true/);
  };
  for (const mark of light) await delegate(mark);
  for (const mark of heavy) await delegate(mark, { heavy: true });
  await delegate(APPROVED, { approval: 'ship the release' });
  for (const mark of own) bot.direct(`TASKMARK-${mark}- my own work`);
  await bot.waitFor(() => [...light, ...heavy.slice(0, SLOTS), own[0]].every(m => bot.of(m).length === 1), 'all running');
  await bot.waitFor(() => Object.values(bot.read().jobs).some(j => j.queued?.length === QUEUED), 'the queue');
  const card = () => bot.sent.flatMap(m => m.reply_markup?.inline_keyboard?.flat() || []).find(b => b.callback_data?.startsWith('orch:yes:'));
  await bot.waitFor(card, 'the approval card');
  return { bot, button: card().callback_data };
}

const running = [...light, ...heavy.slice(0, SLOTS), own[0]];
const waiting = [...heavy.slice(SLOTS), ...own.slice(1), APPROVED];
const everything = [...light, ...heavy, ...own, APPROVED];
function intact(bot, when) {
  const s = bot.read();
  assert.equal(s.orchestra.heavyQueue.length, HEAVY - SLOTS, `${when}: heavy queue`);
  const queue = Object.values(s.jobs).flatMap(j => j.queued || []).map(q => /TASKMARK-(\d+)/.exec(q.prompt)?.[1]).filter(Boolean);
  assert.deepEqual(queue, own.slice(1).map(String), `${when}: queue in order`);
  assert.deepEqual(s.orchestra.approvals.filter(a => a.status === 'pending').length, 1, `${when}: the approval waits`);
  for (const mark of waiting) assert.equal(bot.of(mark).length, 0, `${when}: ${mark} has not started`);
}
const deliveries = bot => bot.runs().filter(r => r.mark === null && !/CALL-\d+ [A-Za-z0-9+\/=]+ END$/m.test(r.input.split('\n').at(-1) || '') && /Result \(CLI finished\)/.test(r.input));

test('crash, graceful restart and then the button: nothing is lost, nothing runs twice', { timeout: 25 * 60_000 }, async t => {
  const { bot, button } = await load(t);
  intact(bot, 'before');
  for (const [times, stop] of [[2, bot.crash], [3, bot.restart]]) {
    await stop();
    bot.start();
    await bot.waitFor(() => running.every(m => bot.of(m).length === times), `recovered ${times}`);
    await delay(2000);
    for (const mark of running) assert.equal(bot.of(mark).length, times, `${mark} once per start`);
    intact(bot, `after start ${times}`);
  }
  bot.press(button);
  bot.press(button);
  await bot.waitFor(() => bot.of(APPROVED).length === 1, 'the approved operation');
  bot.mode('go');
  await bot.waitFor(() => everything.every(m => bot.of(m).length >= 1) && !Object.keys(bot.read().jobs).length && !bot.read().orchestra.outbox?.length && !bot.read().orchestra.heavyQueue?.length, 'all done', 400000);
  await delay(2000);
  for (const mark of running) assert.equal(bot.of(mark).length, 3, `${mark} finished without another run`);
  for (const mark of waiting) assert.equal(bot.of(mark).length, 1, `${mark} ran once`);
  const delegated = [...light, ...heavy, APPROVED];
  assert.equal(bot.read().orchestra.delivered.length, delegated.length, 'one delivery per delegated task');
  for (const mark of delegated) assert.ok(bot.runs().some(r => r.mark === null && new RegExp(`finished ${mark}\\b`).test(r.input)), `the leader got ${mark}`);
});

test('every session hits the limit at once and the bot restarts: one notice, nothing lost, each continued once', { timeout: 25 * 60_000 }, async t => {
  const { bot } = await load(t);
  bot.mode('limit');
  await bot.waitFor(() => Object.values(bot.read().limitQueue?.entries || {}).filter(e => e.status === 'waiting').length >= running.length, 'all paused');
  await delay(5000);
  const notices = bot.sent.filter(m => m.method === 'sendMessage' && /on pause/.test(m.text || ''));
  assert.ok(notices.length <= 2, `notices: ${notices.length}`);
  assert.doesNotMatch(bot.sent.map(m => m.text).join('\n'), /You've hit your 5-hour limit/);
  const paused = () => Object.keys(bot.read().limitQueue.entries).length;
  const count = paused(), before = bot.runs().length;
  await bot.crash();
  bot.start();
  await delay(5000);
  assert.equal(paused(), count, 'the pauses survive the restart');
  assert.equal(bot.runs().length, before, 'and nothing starts into the limit');
  bot.mode('go');
  for (let i = 0; i < 12 && (Object.keys(bot.read().jobs).length || bot.read().orchestra.heavyQueue?.length); i++) {
    bot.press('lq:now');
    await delay(5000);
  }
  await bot.waitFor(() => !Object.keys(bot.read().jobs).length && !bot.read().orchestra.outbox?.length, 'all continued', 90000);
  const resumed = bot.runs().slice(before).filter(r => r.resume && r.mark === 'resume').map(r => r.session_id);
  assert.equal(new Set(resumed).size, resumed.length, 'no session is continued twice');
  for (const mark of own.slice(1)) assert.equal(bot.of(mark).length, 1, `queued ${mark} ran once`);
  for (const mark of heavy.slice(SLOTS)) assert.equal(bot.of(mark).length, 1, `heavy ${mark} ran once`);
});
