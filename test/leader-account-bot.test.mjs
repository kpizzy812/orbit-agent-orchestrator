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

test('the leader moves to a free Claude account instead of queueing the owner behind a limit', { skip }, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-leader-account-'));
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
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ currentProject: 'app', currentAgent: 'claude', onboarding: { step: 'done' } }));
  const child = spawn(process.execPath, [path.resolve('src/bot/bot.mjs')], {
    cwd: home, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    env: { HOME: home, PATH: process.env.PATH, OWNER_ID: '123', PROJECTS_DIR: path.join(home, 'projects'), CLAUDE_BIN: cli,
      DEFAULT_AGENT: 'claude', ORBIT_LANG: 'en', AGY_WORKER_MODE: '1', AGY_ADMIN_MODE: '1', AGY_BOT_DATA_DIR: dir, AGY_ADMIN_ENV_FILE: path.join(home, 'admin.env'), CLAUDE_SUBSCRIPTIONS: 'first,second', CLAUDE_SUB_PRIORITY: 'first,second',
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
  const answered = n => sent.filter(s => /answer from/.test(s)).length >= n;

  sendText('/orchestrator on', 9);
  await waitFor(() => sent.some(s => /Orchestrator/.test(s)));
  sendText('/o remember the blue door', 1);
  await waitFor(() => answered(1));
  assert.equal(runs()[0].account, 'first');

  fs.writeFileSync(limited, 'first');
  sendText('/o second request', 2);
  await waitFor(() => answered(2));
  const [, cut, moved] = runs();
  assert.equal(cut.account, 'first');
  assert.ok(cut.resume, 'the old session was resumed until the limit showed up');
  assert.equal(moved.account, 'second');
  assert.equal(moved.resume, null, 'a new session');
  assert.match(moved.input, /second request/);
  assert.match(moved.input, /blue door/, 'the recent dialog goes along');
  assert.match(sent.join('\n'), /moved to the free Claude account second: first is at its limit/);
  assert.doesNotMatch(sent.join('\n'), /Message queued|will start by itself|on pause/);

  // Both limited: the old behaviour, a queue with the account named.
  fs.writeFileSync(limited, 'first second');
  sendText('/o third request', 3);
  await waitFor(() => Object.values(JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')).limitQueue?.entries || {}).some(e => e.status === 'waiting'));
  await waitFor(() => sent.some(s => /claude \(second\) 5-hour limit/i.test(s)));
});
