import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { appendLocalTranscript } from '../src/bot/history.mjs';

process.env.ORBIT_LANG = 'en';

// Claude accounts exist only for the admin worker, which is root: any other user is a client with one login.
const skip = process.getuid?.() !== 0;

const task = (home, id, jobKey, convId, prompt) => ({ id, jobKey, chatId: 123, threadId: 0, projectKey: 'app', agentId: 'claude', workdir: path.join(home, 'projects/app'), explicitConvId: convId, prompt, displayTitle: prompt });

async function boot(t, seed, env = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-disabled-account-'));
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
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ currentProject: 'app', currentAgent: 'claude', onboarding: { step: 'done' }, ...seed({ home, dir }) }));
  const child = spawn(process.execPath, [path.resolve('src/bot/bot.mjs')], {
    cwd: home, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    env: { HOME: home, PATH: process.env.PATH, OWNER_ID: '123', PROJECTS_DIR: path.join(home, 'projects'), CLAUDE_BIN: cli,
      DEFAULT_AGENT: 'claude', ORBIT_LANG: 'en', AGY_WORKER_MODE: '1', AGY_ADMIN_MODE: '1', AGY_BOT_DATA_DIR: dir, AGY_ADMIN_ENV_FILE: path.join(home, 'admin.env'), CLAUDE_SUBSCRIPTIONS: 'first,second', CLAUDE_SUB_PRIORITY: 'first', CLAUDE_SUB_DISABLED: 'second', ...env,
      CLAUDE_SUB_THIRD_CONFIG_DIR: path.join(home, 'third'),
      CLAUDE_SUB_FIRST_CONFIG_DIR: path.join(home, 'first'), CLAUDE_SUB_SECOND_CONFIG_DIR: path.join(home, 'second') },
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
    if (m.method === 'sendMessage' || m.method === 'sendRichMessage') sent.push(JSON.stringify(m.payload));
    child.send({ type: 'response', id: m.id, result: { ok: true, result: { message_id: m.id } } });
  });
  const sendText = (text, message_id) => child.send({ type: 'update', update: { message: { chat: { id: 123, type: 'private' }, from: { id: 123 }, text, message_id } } });
  const runs = () => (fs.existsSync(runsFile) ? fs.readFileSync(runsFile, 'utf8').split('\n').slice(0, -1).map(JSON.parse) : []);
  const waitFor = async (fn, ms = 20000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (fn()) return; await delay(40); }
    throw new Error(`Timed out. stderr:\n${errors}\nruns:${JSON.stringify(runs().map(r => [r.account, r.resume]))}\nsent:${sent.join('\n')}`);
  };

  return { runs, sent, waitFor, read: () => JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')) };
}

test('a disabled Claude account runs nothing after a restart: waiting work is dropped, running work moves over', { skip }, async (t) => {
  // What a restart finds: one task parked for the reset of the account that is now disabled, one that was running on it.
  const { runs, sent, waitFor, read } = await boot(t, ({ home }) => {
    const until = Date.now() + 3600_000;
    return {
    jobs: { parked: { active: task(home, 1, 'parked', 'conv-parked', 'parked request'), queued: [] }, running: { active: task(home, 2, 'running', 'conv-running', 'running request'), queued: [] } },
    claudePool: { pins: { 'conv-parked': 'second', 'conv-running': 'second' }, exhausted: { second: { until, at: Date.now() } }, cursor: 0 },
    limitQueue: { entries: { parked: { id: 'parked', jobKey: 'parked', taskId: 1, kind: 'task', status: 'waiting', priority: 1, at: Date.now(), chatId: 123, threadId: 0, projectKey: 'app', agentId: 'claude', sub: 'second', convId: 'conv-parked', until, readyAt: until } } } };
  });
  await waitFor(() => sent.some(s => /answer from first/.test(s)) && sent.some(s => /Not started: this task was waiting for the Claude account second/.test(s)));
  await waitFor(() => !Object.keys(read().jobs || {}).length);
  assert.deepEqual(runs().map(r => [r.account, r.resume]), [['first', null]]);
  assert.match(runs()[0].input, /running request/);
  assert.doesNotMatch(runs()[0].input, /parked request/);
  assert.deepEqual(Object.keys(read().limitQueue.entries), []);
  assert.equal(read().claudePool.pins['conv-parked'], 'second', 'the session itself is not touched');
});

test('a finished session of a disabled account, resumed by hand, continues on the main one with a note, and stays there', { skip }, async (t) => {
  const { runs, sent, waitFor, read } = await boot(t, ({ home, dir }) => {
    appendLocalTranscript(dir, 'conv-old', 'user', 'remember the green window');
    return { jobs: { chat: { queued: [task(home, 1, 'chat', 'conv-old', 'first follow-up'), task(home, 2, 'chat', 'conv-old', 'second follow-up')] } },
      claudePool: { pins: { 'conv-old': 'second' }, exhausted: {}, cursor: 0 } };
  }, { CLAUDE_SUBSCRIPTIONS: 'first,second,third', CLAUDE_SUB_RESERVE: 'third' });
  await waitFor(() => runs().length === 2 && !Object.keys(read().jobs || {}).length);
  const [one, two] = runs();
  assert.deepEqual([one.account, one.resume], ['first', null]);
  assert.match(one.input, /green window/, 'the recent lines go along');
  assert.equal(two.account, 'first');
  assert.match(two.resume, /^conv-first-/, 'the successor is resumed, not the old dialog once more');
  assert.equal(sent.filter(s => /This session was on the Claude account second, which is switched off/.test(s)).length, 1);
  assert.equal(read().claudePool.pins['conv-old'], 'second');
});
