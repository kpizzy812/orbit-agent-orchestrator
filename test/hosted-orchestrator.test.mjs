import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { spawn } from 'node:child_process';
import { createRunnerHub } from '../src/hosted/runner-hub.mjs';
import { createRunnerHandler } from '../src/hosted/runner-http.mjs';
import { createHostedBridge } from '../src/hosted/hosted-bridge.mjs';
import { createOrchestratorHost, enroll, runLoop } from '../runner/orbit-runner.mjs';

// Hosted mode end to end: fake Telegram on our side, the real bot.mjs orchestrator inside a real
// runner on "the tenant's VPS" (a temp HOME), a fake agent CLI as the model. Only Telegram and the
// model are replaced; hub, HTTP, runner, IPC, orchestrator, approvals and memory are the real code.
const APP = fileURLToPath(new URL('..', import.meta.url));
const CALL = path.join(APP, 'scripts/orchestra-call.mjs');
const A = 10001, B = 10002;

function world(t, { tenantIds = [A, B], now } = {}) {
  const calls = [];
  let nextId = 100;
  const telegram = async (method, payload) => { calls.push({ method, payload }); return { ok: true, result: { message_id: ++nextId } }; };
  const ids = new Set(tenantIds);
  const tenants = { has: (id) => ids.has(id), add: (id) => ids.add(id), remove: (id) => ids.delete(id) };
  const scheduled = [];
  let bridge;
  const hub = createRunnerHub({ ...(now ? { now } : {}), onTelegram: (tenant, method, payload) => bridge.handleRunnerTelegram(tenant, method, payload) });
  bridge = createHostedBridge({ hub, telegram, download: async () => 'eA==', tenants, publicUrl: 'https://gw.test', adminId: 42,
    ...(now ? { now } : {}), schedule: (fn, ms) => scheduled.push({ fn, ms }) });
  const msg = (from, text, extra = {}) => bridge.dispatch({ update_id: ++nextId, message: { message_id: ++nextId, chat: { id: from, type: 'private' }, from: { id: from }, text, ...extra } });
  const press = (from, data, id = `cb-${++nextId}`) => bridge.dispatch({ update_id: ++nextId, callback_query: { id, from: { id: from }, data, message: { message_id: 5, chat: { id: from, type: 'private' } } } });
  const textOf = (c) => String(c.payload?.text ?? c.payload?.rich_message?.markdown ?? c.payload?.caption ?? '');
  const to = (chat) => calls.filter((c) => c.payload?.chat_id === chat);
  const waitFor = async (pred, what, ms = 20000) => {
    for (const end = Date.now() + ms; Date.now() < end; await delay(25)) { const hit = calls.find(pred); if (hit) return hit; }
    throw new Error(`timeout waiting for ${what}; calls: ${JSON.stringify(calls.map((c) => [c.method, c.payload?.chat_id, textOf(c).slice(0, 80)]))}`);
  };
  t.after(() => { for (const fn of world.cleanups.splice(0)) fn(); });
  return { hub, bridge, calls, tenants, scheduled, msg, press, textOf, to, waitFor };
}
world.cleanups = [];

async function serve(t, hub) {
  const server = http.createServer(createRunnerHandler(hub, { publicUrl: 'http://127.0.0.1' }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
}

// A tenant VPS: own HOME, projects, bot data dir and a fake agent CLI standing in for the model.
function vps(t, name, cliBody) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `hosted-${name}-`));
  const projects = path.join(home, 'projects');
  for (const p of ['control', 'demo']) fs.mkdirSync(path.join(projects, p), { recursive: true });
  const data = path.join(home, '.local/share/agy-bot');
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'state.json'), JSON.stringify({ currentProject: 'control', onboarding: { step: 'done' } }));
  const cli = path.join(home, 'cli.mjs');
  fs.writeFileSync(cli, `#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
const prompt = process.argv[process.argv.indexOf('-p') + 1] || '';
const project = process.cwd().split('/').pop();
fs.appendFileSync(process.env.HOME + '/runs', project + '\\n');
const call = (o) => execFileSync(process.execPath, [${JSON.stringify(CALL)}], { input: JSON.stringify(o) }).toString();
let response = 'ok';
${cliBody}
console.log(JSON.stringify({ event: 'init', conversation_id: project }));
console.log(JSON.stringify({ event: 'result', result: { response, conversation_id: project } }));
`, { mode: 0o700 });
  const box = { home, projects, cli, runs: () => (fs.existsSync(path.join(home, 'runs')) ? fs.readFileSync(path.join(home, 'runs'), 'utf8') : '') };
  t.after(async () => {
    await box.shutdown?.();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  return box;
}

async function connectRunner(t, w, url, tenant, box) {
  const { code } = w.hub.createEnrollment(String(tenant));
  const cfg = await enroll(url, code, { agents: ['agy'], save() {} });
  cfg.projectsDir = box.projects;
  let stderr = '', closed;
  const host = createOrchestratorHost(cfg, {
    appDir: APP, agents: () => ['agy'],
    env: { HOME: box.home, PATH: process.env.PATH, AGY_BIN: box.cli, DEFAULT_AGENT: 'agy', LANG: 'C.UTF-8' },
    spawnImpl: (bin, args, opts) => {
      const c = spawn(bin, args, opts);
      closed = new Promise(resolve => c.once('close', resolve));
      c.stderr?.on('data', (d) => { stderr += d; });
      return c;
    },
  });
  const controller = new AbortController();
  let forgotten = false;
  const loop = runLoop(cfg, { host, signal: controller.signal, heartbeatMs: 300, sleep: () => delay(20), forget: () => { forgotten = true; },
    agentLogins: () => [{ id: 'agy', found: true, loggedIn: 'unknown' }, { id: 'claude', found: true, loggedIn: 'yes' }] });
  box.shutdown = async () => { controller.abort(); host.stop('SIGKILL'); await closed; await loop; };
  for (let i = 0; i < 100 && !w.hub.listRunners(String(tenant))[0]?.status; i++) await delay(20);
  return { cfg, host, loop, stderr: () => stderr, forgotten: () => forgotten };
}

test('tenant message goes through the gateway to the orchestrator on their runner and the answer comes back to their chat', async (t) => {
  const w = world(t);
  const url = await serve(t, w.hub);
  const box = vps(t, 'a', `if (project === 'control') response = 'Hello from the orchestrator on the VPS ' + (prompt.includes('How much') ? 'answer-42' : '');`);
  const r = await connectRunner(t, w, url, A, box);
  await w.msg(A, '/orchestrator on');
  await w.msg(A, '/o How much is it?');
  const answer = await w.waitFor((c) => c.payload?.chat_id === A && w.textOf(c).includes('answer-42'), 'orchestrator answer');
  assert.equal(answer.payload.chat_id, A, r.stderr());
  // The LLM turn ran on the tenant's machine, in its own data dir; nothing reached another chat.
  assert.match(box.runs(), /control/);
  assert.ok(w.calls.every((c) => c.payload?.chat_id === A || c.payload?.callback_query_id), JSON.stringify(w.calls.map((c) => c.method)));
  assert.ok(fs.existsSync(path.join(box.home, '.local/share/agy-bot/memory.sqlite')));
});

test('approval loop: orchestrator asks, tenant presses the Telegram button, the approved task runs on their VPS', async (t) => {
  const w = world(t);
  const url = await serve(t, w.hub);
  const box = vps(t, 'appr', `
if (project === 'control' && prompt.endsWith('push demo')) {
  call({ action: 'delegate', project: 'demo', agent: 'agy', text: 'git push demo main', approval: 'git push: project demo, branch main, origin' });
  response = 'Approval request sent';
} else if (project === 'demo') {
  const proof = call({ action: 'approval' });
  response = proof.includes('git push') ? 'PUSHED-WITH-APPROVAL' : 'NO-APPROVAL ' + proof;
} else if (project === 'control') response = 'Orchestrator: ' + (prompt.includes('PUSHED-WITH-APPROVAL') ? 'push done' : 'ok');`);
  const r = await connectRunner(t, w, url, A, box);
  await w.msg(A, '/orchestrator on');
  await w.msg(A, '/o push demo');
  const card = await w.waitFor((c) => c.payload?.chat_id === A && JSON.stringify(c.payload.reply_markup || {}).includes('orch:yes:'), 'approval card');
  assert.doesNotMatch(box.runs(), /demo/, 'nothing runs before the button');
  const yes = card.payload.reply_markup.inline_keyboard.flat().find((b) => b.callback_data?.startsWith('orch:yes:')).callback_data;
  // A press by another Telegram user never reaches tenant A's orchestrator.
  await w.press(B, yes);
  await delay(300);
  assert.doesNotMatch(box.runs(), /demo/);
  await w.press(A, yes, 'cb-owner');
  await w.waitFor((c) => c.payload?.chat_id === A && w.textOf(c).includes('PUSHED-WITH-APPROVAL'), 'approved task result', 30000);
  assert.match(box.runs(), /demo/, r.stderr());
  assert.ok(w.calls.some((c) => c.method === 'answerCallbackQuery' && c.payload.callback_query_id === 'cb-owner'));
});

test('two tenants: each orchestrator answers only its own chat and a runner cannot reach the other tenant', async (t) => {
  const w = world(t);
  const url = await serve(t, w.hub);
  const reply = `response = 'reply-from ' + process.env.HOME;`;
  const boxA = vps(t, 'ta', reply), boxB = vps(t, 'tb', reply);
  const ra = await connectRunner(t, w, url, A, boxA);
  const rb = await connectRunner(t, w, url, B, boxB);
  await w.msg(A, 'Hello'); await w.msg(B, 'Hello');
  await w.waitFor((c) => c.payload?.chat_id === A && w.textOf(c).includes('reply-from'), 'A reply');
  await w.waitFor((c) => c.payload?.chat_id === B && w.textOf(c).includes('reply-from'), 'B reply');
  assert.ok(w.to(A).every((c) => !w.textOf(c).includes(boxB.home)));
  assert.ok(w.to(B).every((c) => !w.textOf(c).includes(boxA.home)));
  assert.ok(w.to(A).some((c) => w.textOf(c).includes(boxA.home)));
  // The gateway scopes runner Telegram calls to the runner's own tenant chat, files and callbacks.
  await assert.rejects(w.hub.telegram(ra.cfg.token, 'sendMessage', { chat_id: B, text: 'x' }), { code: 'forbidden' });
  await assert.rejects(w.hub.telegram(rb.cfg.token, 'answerCallbackQuery', { callback_query_id: 'cb-owner' }), { code: 'forbidden' });
  await assert.rejects(w.hub.telegram(ra.cfg.token, 'getMe', {}), { code: 'forbidden' });
  await assert.rejects(w.hub.telegram(ra.cfg.token, 'sendMessage', { chat_id: A, message_thread_id: 3, text: 'x' }), { code: 'forbidden' });
  // Each orchestrator kept its own data dir.
  assert.ok(fs.existsSync(path.join(boxA.home, '.local/share/agy-bot/state.json')) && fs.existsSync(path.join(boxB.home, '.local/share/agy-bot/state.json')));
});

test('/disconnect stops the hosted orchestrator on the VPS and the runner forgets its token', async (t) => {
  const w = world(t);
  const url = await serve(t, w.hub);
  const box = vps(t, 'disc', `response = 'alive';`);
  const r = await connectRunner(t, w, url, A, box);
  await w.msg(A, 'Hello');
  await w.waitFor((c) => c.payload?.chat_id === A && w.textOf(c).includes('alive'), 'reply before disconnect');
  await w.msg(A, '/disconnect');
  assert.equal(await Promise.race([r.loop, delay(5000, 'timeout')]), 'revoked');
  assert.ok(r.forgotten());
  for (let i = 0; i < 100 && r.host.status().state !== 'stopped'; i++) await delay(20);
  assert.equal(r.host.status().state, 'stopped');
  await w.msg(A, 'once more');
  assert.match(w.textOf(w.to(A).at(-1)), /No server is connected/);
});

test('offline, missing or crashed runner gives the tenant a clear message instead of silence', async (t) => {
  let clock = 1_000_000;
  const w = world(t, { now: () => clock });
  await w.msg(A, 'anyone there?');
  assert.match(w.textOf(w.to(A).at(-1)), /No server is connected.*\/connect/);
  const { token } = w.hub.enroll(w.hub.createEnrollment(String(A)).code, { name: 'my-vps', agents: ['claude'] });
  w.hub.heartbeat(token, { version: '0.2.0', orchestrator: { state: 'crashed', error: 'exited 1: Cannot find module' } });
  await w.msg(A, 'are you there?');
  assert.match(w.textOf(w.to(A).at(-1)), /orchestrator is not running on it \(crashed: exited 1: Cannot find module\)/);
  w.hub.heartbeat(token, { version: '0.2.0', orchestrator: { state: 'running' } });
  await w.msg(A, 'and now?');
  assert.equal(w.to(A).length, 2, 'delivered to the runner inbox, no error');
  // The runner accepted nothing and then disappeared: the queued message expires with a notice.
  clock += 3 * 60_000; w.hub.sweep();
  await delay(10);
  assert.match(w.textOf(w.to(A).at(-1)), /stopped picking up messages/);
  await w.msg(A, 'hello?');
  assert.match(w.textOf(w.to(A).at(-1)), /"my-vps" is not reachable, last contact 3 min ago/);
  // A button press while offline is answered on the button itself.
  await w.press(A, 'orch:yes:abc', 'cb-off');
  const answer = w.calls.at(-1);
  assert.equal(answer.method, 'answerCallbackQuery');
  assert.match(answer.payload.text, /not reachable/);
});

test('runner whose orchestrator keeps crashing tells the tenant in Telegram', async (t) => {
  const w = world(t);
  const url = await serve(t, w.hub);
  const { code } = w.hub.createEnrollment(String(A));
  const cfg = await enroll(url, code, { agents: ['claude'], save() {} });
  const { EventEmitter } = await import('node:events');
  const crashing = () => {
    const c = new EventEmitter(); c.connected = false; c.kill = () => {}; c.stderr = new EventEmitter();
    setImmediate(() => { c.stderr.emit('data', 'Error: boom\n'); c.emit('exit', 1, null); });
    return c;
  };
  const host = createOrchestratorHost(cfg, { appDir: APP, agents: () => ['claude'], env: { HOME: os.tmpdir() }, spawnImpl: crashing, maxRestarts: 0 });
  host.start();
  await delay(30);
  assert.deepEqual(host.status(), { state: 'crashed', error: 'exited 1: Error: boom' });
  await w.waitFor((c) => c.payload?.chat_id === A && /is not starting \(exited 1: Error: boom\)/.test(w.textOf(c)), 'crash notice');
  host.stop();
});

test('/connect, /doctor and /disconnect are handled by the gateway and never forwarded', async (t) => {
  const w = world(t);
  const url = await serve(t, w.hub);
  const logs = [];
  const orig = { log: console.log, error: console.error, info: console.info };
  for (const k of Object.keys(orig)) console[k] = (...a) => logs.push(a.join(' '));
  t.after(() => Object.assign(console, orig));
  await w.msg(A, '/connect');
  const first = w.textOf(w.to(A).at(-1));
  const code1 = /ORBIT_ENROLL_CODE=([\w-]+) sh/.exec(first)[1];
  assert.match(first, /curl -fsSL https:\/\/gw\.test\/install\.sh \| ORBIT_ENROLL_CODE=/);
  assert.equal(w.scheduled.length, 1, 'connect message is deleted when the code expires');
  await w.msg(A, '/connect');
  const code2 = /ORBIT_ENROLL_CODE=([\w-]+) sh/.exec(w.textOf(w.to(A).at(-1)))[1];
  assert.notEqual(code1, code2);
  await assert.rejects(enroll(url, code1, { agents: ['claude'], save() {} }), /Invalid or expired/);   // superseded
  const cfg = await enroll(url, code2, { agents: ['claude'], save() {} });
  assert.equal(cfg.tenantId, String(A));
  assert.ok(!logs.join('\n').includes(code2) && !logs.join('\n').includes(cfg.token), 'codes and tokens are never logged');
  w.hub.heartbeat(cfg.token, { version: '0.2.0', agents: [{ id: 'claude', found: true, loggedIn: 'yes' }, { id: 'codex', found: true, loggedIn: 'no' }, { id: 'gemini', found: false }],
    orchestrator: { state: 'running' } });
  await w.msg(A, '/doctor');
  const doc = w.textOf(w.to(A).at(-1));
  assert.match(doc, /🟢 online/); assert.match(doc, /Runner: 0\.2\.0/); assert.match(doc, /Last heartbeat: \d+ s ago/);
  assert.match(doc, /Orchestrator: running/); assert.match(doc, /✅ claude: found, login: signed in/);
  assert.match(doc, /⚠️ codex: found, login: not signed in/); assert.match(doc, /— gemini: not found/);
  assert.ok(!doc.includes(cfg.token) && !doc.includes(code2));
  // Control commands never reach the runner.
  assert.equal((await w.hub.poll(cfg.token, { waitMs: 0 })).updates, undefined);
  await w.msg(A, '/disconnect');
  assert.match(w.textOf(w.to(A).at(-1)), /Servers disconnected: 1/);
  await assert.rejects(w.hub.poll(cfg.token, { waitMs: 0 }), { code: 'revoked' });
  await assert.rejects(w.hub.telegram(cfg.token, 'sendMessage', { chat_id: A, text: 'x' }), { code: 'revoked' });
  await w.msg(A, '/doctor');
  assert.match(w.textOf(w.to(A).at(-1)), /No server is connected/);
});

test('only invited tenants are served; the admin invites and removes them', async (t) => {
  const w = world(t, { tenantIds: [] });
  const stranger = 10099;
  await w.msg(stranger, '/connect');
  assert.equal(w.calls.length, 0);
  await w.msg(stranger, '/start');
  assert.match(w.textOf(w.calls.at(-1)), /Your Telegram ID: 10099/);
  await w.msg(stranger, '/invite 10098');
  assert.equal(w.tenants.has(10098), false, 'only the admin invites');
  await w.msg(42, `/invite ${stranger}`);
  assert.equal(w.tenants.has(stranger), true);
  await w.msg(stranger, '/connect');
  assert.match(w.textOf(w.calls.at(-1)), /install\.sh/);
  await w.msg(42, `/uninvite ${stranger}`);
  assert.equal(w.tenants.has(stranger), false);
  // Group chats are never relayed in hosted mode.
  w.tenants.add(A);
  await w.bridge.dispatch({ message: { message_id: 1, chat: { id: -100, type: 'supergroup' }, from: { id: A }, text: '/connect' } });
  assert.equal(w.to(-100).length + w.to(A).filter((c) => /install/.test(w.textOf(c))).length, 0);
});
