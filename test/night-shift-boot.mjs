// A real bot process with a fake Claude CLI for the tests of the night shift: account `first` is the ordinary one, `second` the reserve.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

export async function boot(t, { limited = '', slow = '', broken = '', items = ['alpha'], topic = 0, refuse = null } = {}) {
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
  fs.writeFileSync(file('broken'), broken);
  fs.writeFileSync(file('admin.env'), '');
  // The clock of the bot can be moved while it runs: the number in the file is added to the real time.
  fs.writeFileSync(file('clock'), '0');
  fs.writeFileSync(file('clock.mjs'), `import fs from 'node:fs';
const Real = Date, read = () => { try { return Number(fs.readFileSync(${JSON.stringify(file('clock'))}, 'utf8')) || 0; } catch { return 0; } };
globalThis.Date = class extends Real { constructor(...a) { super(...(a.length ? a : [Real.now() + read()])); } static now() { return Real.now() + read(); } };
`);
  const cli = file('claude-cli.mjs');
  fs.writeFileSync(cli, `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
const args = process.argv.slice(2), has = (file, x) => fs.readFileSync(path.join(${JSON.stringify(home)}, file), 'utf8').includes(x);
let stdin = '';
process.stdin.on('data', c => { stdin += c; });
await new Promise(r => { process.stdin.on('end', r); setTimeout(r, 700); });
const account = path.basename(process.env.CLAUDE_CONFIG_DIR || 'ambient');
const session_id = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : 'conv-' + account + '-' + process.pid;
fs.appendFileSync(${JSON.stringify(runsFile)}, JSON.stringify({ account, pid: process.pid, cwd: process.cwd(), input: stdin + args.join(' ') }) + '\\n');
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id }));
// The leader in these tests is a script: CALL <base64 of json> END in its input is a call of an orchestrator tool.
const wanted = [...(stdin + args.join(' ')).matchAll(/CALL ([A-Za-z0-9+\\/=]+) END/g)].at(-1);
if (wanted) {
  const answer = await new Promise(done => { let out = ''; const c = net.connect(process.env.AGY_FILE_SOCKET, () => c.end(JSON.stringify({ token: process.env.AGY_FILE_TOKEN, orchestra: JSON.parse(Buffer.from(wanted[1], 'base64').toString()) }))); c.on('data', x => { out += x; }); c.on('end', () => done(out)); c.on('error', e => done(e.message)); });
  fs.appendFileSync(${JSON.stringify(file('calls'))}, answer + '\\n');
}
process.on('SIGTERM', () => { fs.appendFileSync(${JSON.stringify(file('killed'))}, account + '\\n'); process.exit(143); });
if (has('broken', account)) { console.error('Invalid API key'); process.exit(1); }
if (has('slow', account)) await new Promise(r => setTimeout(r, 60000));
const off = has('limited', account);
console.log(JSON.stringify({ type: 'result', is_error: off, result: off ? "You've hit your 5-hour limit · resets 11:59pm (UTC)" : 'answer from ' + account, session_id }));
process.exit(off ? 1 : 0);
`, { mode: 0o700 });
  const at = Date.now();
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ currentProject: 'app', currentAgent: 'claude', onboarding: { step: 'done' },
    ...(topic ? { contexts: { [`-1001:${topic}`]: { chatId: -1001, threadId: topic, projectKey: 'app', agentId: 'claude', title: 'Orchestrator' } } } : {}),
    orchestra: { enabled: true, chatId: topic ? -1001 : 123, threadId: topic, agent: 'claude', generation: 'g1', peers: 'off', events: [], audit: [], meetings: [], spend: [], delivered: [],
      autonomy: { planAt: at + 86_400_000, decisions: [], items: items.map((title, i) => ({ id: `item-${i}`, project: 'app', status: 'todo', triage: 'accepted', title: `Task ${title}`, brief: `Improve ${title} locally`, agent: 'claude', impact: 5 - i, dependsOn: [], createdAt: at + i, updatedAt: at })) } } }));
  const start = () => spawn(process.execPath, ['--import', file('clock.mjs'), path.resolve('src/bot/bot.mjs')], { cwd: home, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    env: { HOME: home, PATH: process.env.PATH, OWNER_ID: '123', PROJECTS_DIR: path.join(home, 'projects'), CLAUDE_BIN: cli, DEFAULT_AGENT: 'claude', ORBIT_LANG: 'en', ORBIT_TZ: 'UTC', AGY_WORKER_MODE: '1', AGY_ADMIN_MODE: '1',
      AGY_BOT_DATA_DIR: dir, AGY_ADMIN_ENV_FILE: file('admin.env'), CLAUDE_SUBSCRIPTIONS: 'first,second', CLAUDE_SUB_RESERVE: 'second', CLAUDE_SUB_FIRST_CONFIG_DIR: file('first'), CLAUDE_SUB_SECOND_CONFIG_DIR: file('second'),
      ORBIT_SHIFT_MIN_FREE_MEM_GB: '0', ORBIT_DISK_MIN_FREE_GB: '0' } });
  let child = start();
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) await new Promise(resolve => { child.once('exit', resolve); child.kill(); });
    killRuns();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  let errors = '';
  const sent = [];
  const listen = () => {
    child.stderr.on('data', c => { errors += c; });
    child.on('message', m => {
      if (m.type !== 'request') return;
      const refused = refuse?.(m); // 'gone': the topic was deleted; 'hang': Telegram never answers
      if (refused === 'hang') return;
      if (refused === 'gone') return child.send({ type: 'response', id: m.id, result: { ok: false, error_code: 400, description: 'Bad Request: message thread not found' } });
      if (['sendMessage', 'sendRichMessage', 'editMessageText', 'sendPhoto'].includes(m.method)) sent.push(m.payload);
      child.send({ type: 'response', id: m.id, result: { ok: true, result: { message_id: m.id } } });
    });
  };
  listen();
  // A crash: no chance to save or to say goodbye; systemd then kills what is left of the service. After it the same data folder again.
  const crash = async () => { await new Promise(done => { child.once('exit', done); child.kill('SIGKILL'); }); killRuns(); };
  const again = () => { child = start(); listen(); };
  const lines = name => fs.existsSync(file(name)) ? fs.readFileSync(file(name), 'utf8').trim().split('\n').filter(Boolean) : [];
  // A run appends its line while the test reads: only the lines that are written whole count.
  const runs = () => (fs.existsSync(runsFile) ? fs.readFileSync(runsFile, 'utf8').split('\n').slice(0, -1).map(JSON.parse) : []);
  function killRuns() { for (const { pid } of runs()) try { process.kill(pid, 'SIGKILL'); } catch {} }
  const read = () => JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  const waitFor = async (fn, what, ms = 25000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { try { if (fn()) return; } catch {} await delay(50); }
    throw new Error(`Timed out: ${what}\n${errors.slice(-2500)}\nruns: ${runs().map(r => r.account)}\nitems: ${JSON.stringify(read().orchestra.autonomy.items.map(x => [x.title, x.status, x.result?.status]))}\nshift: ${JSON.stringify(read().orchestra.shift)}\nsent: ${sent.map(p => p.text).join('\n--\n').slice(-2500)}`);
  };
  const labelled = label => sent.flatMap(p => p.reply_markup?.inline_keyboard?.flat() || []).filter(b => label.test(b.text)).at(-1);
  let n = 0;
  const say = (text, from = 123) => child.send({ type: 'update', update: { message: { chat: { id: 123, type: 'private' }, from: { id: from }, text, message_id: ++n } } });
  const inTopic = (text, extra = {}) => child.send({ type: 'update', update: { message: { chat: { id: -1001, type: 'supergroup', is_forum: true }, message_thread_id: topic, is_topic_message: true, from: { id: 123 }, text, message_id: ++n, ...extra } } });
  const press = (data, from = 123) => child.send({ type: 'update', update: { callback_query: { id: `cb${++n}`, from: { id: from }, data, message: { chat: { id: 123, type: 'private' }, message_id: 500 } } } });
  const click = async label => { await waitFor(() => labelled(label), `button ${label}`); press(labelled(label).callback_data); };
  const clock = hours => new Date(Date.now() + hours * 3_600_000).toISOString().slice(11, 16);
  return { inTopic, crash, again, lines, shiftClock: ms => fs.writeFileSync(file('clock'), String(ms)), say, press, click, labelled, runs, read, sent, waitFor, clock, file, home, on: id => runs().filter(r => r.account === id), text: () => sent.map(p => p.text || '').join('\n') };
}
