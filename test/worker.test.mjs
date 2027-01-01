import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, execFileSync } from 'node:child_process';
import { createTopicWorktree, removeTopicWorktree, worktreeList } from '../src/agents/git-workspaces.mjs';
import { createAgentRegistry, prewarmModels, readAllowRules } from '../src/agents/agents.mjs';
import { useWorktreesRoot } from './worktree-root.mjs';

const botPath = fileURLToPath(new URL('../src/bot/bot.mjs', import.meta.url));

// Admin worker mode is only honoured for uid 0 (see ADMIN_MODE in src/bot/bot.mjs); CI runs unprivileged.
const ADMIN_ONLY = process.getuid?.() === 0 ? {} : { skip: 'admin worker mode requires root' };

test('Claude subagent events update status without leaking helper text into the reply', () => {
  const claude = createAgentRegistry().getExact('claude');
  assert.equal(claude.env.CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS, '0');
  const args = claude.buildArgs({ prompt: 'task' });
  assert.ok(args.includes('--forward-subagent-text'));
  const liveArgs = claude.buildArgs({ prompt: 'task', liveStdin: true });
  assert.equal(liveArgs[liveArgs.indexOf('--input-format') + 1], 'stream-json');
  assert.ok(liveArgs.includes('--replay-user-messages'));
  assert.equal(liveArgs.includes('task'), false);
  assert.equal(args.includes('--disallowedTools'), false);
  const withoutWebSearch = claude.buildArgs({ prompt: 'task', disallowedTools: ['WebSearch'] });
  assert.equal(withoutWebSearch[withoutWebSearch.indexOf('--disallowedTools') + 1], 'WebSearch');
  assert.ok(withoutWebSearch.includes('--dangerously-skip-permissions'));
  const configured = claude.buildArgs({ prompt: 'task', bridgePath: '/opt/orbit/scripts/agent-bridge.mjs' });
  assert.match(configured[configured.indexOf('--mcp-config') + 1], /agent-bridge\.mjs/);
  const acc = { streamed: '', subagents: new Map() };
  const feed = (event) => claude.parseLine(JSON.stringify(event), acc);
  feed({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tool-1', name: 'Agent',
    input: { name: 'reviewer', model: 'sonnet', effort: 'high' } }] } });
  assert.equal(acc.subagents.get('tool-1').model, 'sonnet');
  acc.convId = 'parent-session';
  feed({ type: 'assistant', parent_tool_use_id: 'tool-1', session_id: 'helper-session', message: { content: [
    { type: 'text', text: 'Private helper thoughts' }, { type: 'tool_use', name: 'Read', input: { file_path: '/tmp/x' } },
  ] } });
  assert.equal(acc.streamed, '');
  assert.equal(acc.convId, 'parent-session');
  assert.match(acc.subagents.get('tool-1').action, /x/);
  feed({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'Done' }] } });
  assert.equal(acc.subagents.size, 0);
  // Async subagent stays tracked after launch and clears on task_notification.
  feed({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tool-bg', name: 'Agent',
    input: { name: 'sample-helper', model: 'opus', effort: 'high' } }] } });
  feed({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tool-bg', content: 'Async agent launched successfully.' }] } });
  assert.equal(acc.subagents.has('tool-bg'), true);
  feed({ type: 'system', subtype: 'task_notification', tool_use_id: 'tool-bg', status: 'completed' });
  assert.equal(acc.subagents.size, 0);
});

test('Codex photo prompt remains positional before the variadic image option', () => {
  const codex = createAgentRegistry().getExact('codex');
  for (const convId of [null, '01a22aa0-c98c-75e2-a4cd-2718e6640c5e']) {
    const args = codex.buildArgs({ prompt: 'Describe the picture', convId, imagePath: '/tmp/photo.jpg' });
    assert.deepEqual(args.slice(-3), ['Describe the picture', '--image', '/tmp/photo.jpg']);
    if (convId) assert.deepEqual(args.slice(0, 3), ['exec', 'resume', convId]);
  }
  assert.equal(codex.buildArgs({ prompt: 'Plain text', convId: null }).at(-1), 'Plain text');
});

// Waits end on the awaited event or on the worker exiting. The deadline only stops a hung run: it is not a speed
// check, so it is far above what a loaded machine needs.
const HANG_GUARD_MS = 60_000;

async function waitUntil(child, condition, details) {
  const deadline = Date.now() + HANG_GUARD_MS;
  let lastError = '';
  const met = () => { try { return condition(); } catch (err) { lastError = err.message; return false; } };
  while (!met()) {
    const exited = child.exitCode !== null || child.signalCode !== null;
    if (exited || Date.now() > deadline) {
      if (met()) return;
      assert.fail(`${exited ? 'Worker exited' : 'Timed out'} while waiting. ${details()} ${lastError}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

// Undefined until the file holds complete JSON: it can be observed while the fake agent is still writing it.
const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return undefined; } };

// Each worker gets its own temporary directory, so leftovers of other runs on the machine cannot affect it.
function privateTmp(home) {
  const dir = path.join(home, 'tmp');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function requestFor(child, timeout = HANG_GUARD_MS) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); reject(new Error('No worker request')); }, timeout);
    const onMessage = (message) => {
      if (message.type !== 'request') return;
      cleanup();
      resolve(message);
    };
    const onExit = (code) => { cleanup(); reject(new Error(`Worker exited: ${code}`)); };
    function cleanup() { clearTimeout(timer); child.off('message', onMessage); child.off('exit', onExit); }
    child.on('message', onMessage);
    child.on('exit', onExit);
  });
}

test('worker uses private per-home state and gateway IPC without bot token', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-worker-test-'));
  const projects = path.join(home, 'projects');
  fs.mkdirSync(projects, { mode: 0o700 });
  const child = spawn(process.execPath, [botPath], {
    cwd: home,
    env: { HOME: home, TMPDIR: privateTmp(home), PATH: process.env.PATH, AGY_WORKER_MODE: '1', OWNER_ID: '123', PROJECTS_DIR: projects, DEFAULT_AGENT: 'claude' },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill();
      await exited;
    }
    fs.rmSync(home, { recursive: true, force: true });
  });
  let stderr = '';
  child.stderr.on('data', (buffer) => { stderr += buffer; });
  const pending = requestFor(child);
  child.send({ type: 'update', update: { message: { chat: { id: 123, type: 'private' }, from: { id: 123 }, text: '/start', message_id: 1 } } });
  const request = await pending;
  assert.equal(request.method, 'sendMessage', stderr);
  assert.equal(request.payload.chat_id, 123);
  assert.equal(fs.existsSync(path.join(home, '.local/share/agy-bot/state.json')), true);
  child.send({ type: 'response', id: request.id, result: { ok: true, result: { message_id: 2 } } });
  const richReply = requestFor(child);
  child.send({ type: 'update', update: { message: { chat: { id: 123, type: 'private' }, from: { id: 123 }, message_id: 3,
    rich_message: { blocks: [{ type: 'paragraph', text: ['/', { type: 'bold', text: 'start' }] }] } } } });
  const richRequest = await richReply;
  assert.equal(richRequest.method, 'sendMessage', stderr);
  assert.equal(richRequest.payload.chat_id, 123);
  child.send({ type: 'response', id: richRequest.id, result: { ok: true, result: { message_id: 4 } } });
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(child.exitCode, null, stderr);
});

test('agent tables are sent as native rich Markdown', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-rich-table-test-'));
  const projects = path.join(home, 'projects');
  fs.mkdirSync(path.join(projects, 'demo'), { recursive: true }); // client mode needs a real project
  const data = path.join(home, '.local', 'share', 'agy-bot');
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'state.json'), JSON.stringify({ onboarding: { step: 'done' } }));
  const table = '| Option | Why |\n|---|---|\n| **New path** | Another role |';
  const bin = path.join(home, 'fake-agy');
  fs.writeFileSync(bin, '#!/usr/bin/env node\n' +
    `process.stdout.write(JSON.stringify({event:'result',result:{conversation_id:'rich-test',response:${JSON.stringify(table)},status:'SUCCESS'}})+'\\n');\n`,
  { mode: 0o700 });
  const child = spawn(process.execPath, [botPath], {
    cwd: home,
    env: { HOME: home, TMPDIR: privateTmp(home), PATH: process.env.PATH, AGY_WORKER_MODE: '1', OWNER_ID: '123',
      PROJECTS_DIR: projects, DEFAULT_PROJECT: 'demo', DEFAULT_AGENT: 'agy', AGY_BIN: bin },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill();
      await exited;
    }
    fs.rmSync(home, { recursive: true, force: true });
  });
  let stderr = '';
  child.stderr.on('data', (buffer) => { stderr += buffer; });
  const pending = requestFor(child);
  child.send({ type: 'update', update: { message: { chat: { id: 123, type: 'private' },
    from: { id: 123 }, text: 'Show the table', message_id: 1 } } });
  let request = await pending;
  const methods = [];
  while (request.method !== 'sendRichMessage') {
    methods.push(request.method);
    const next = requestFor(child);
    child.send({ type: 'response', id: request.id, result: { ok: true, result: { message_id: 2 } } });
    request = await next.catch((err) => { throw new Error(`${err.message}; methods: ${methods.join(', ')}; stderr: ${stderr}`); });
  }
  assert.equal(request.payload.chat_id, 123, stderr);
  assert.ok(request.payload.rich_message.markdown.includes(table));
  assert.equal(request.payload.parse_mode, undefined);
  child.send({ type: 'response', id: request.id, result: { ok: true, result: { message_id: 3 } } });
});

test('agent file socket returns a response after an asynchronous photo upload', ADMIN_ONLY, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-photo-test-'));
  const projects = path.join(home, 'projects');
  const data = path.join(home, 'data');
  fs.mkdirSync(projects);
  fs.mkdirSync(data);
  const photo = path.join(projects, 'photo.png');
  const probe = path.join(home, 'response.json');
  const fakeAgent = path.join(home, 'fake-agent.mjs');
  fs.writeFileSync(photo, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lN8AAAAASUVORK5CYII=', 'base64'));
  fs.writeFileSync(fakeAgent, `#!/usr/bin/env node
import fs from 'node:fs';
import net from 'node:net';
const conn = net.createConnection(process.env.AGY_FILE_SOCKET);
let response = '';
conn.setEncoding('utf8');
conn.on('connect', () => conn.end(JSON.stringify({ token: process.env.AGY_FILE_TOKEN, files: [{ path: process.env.AGY_TEST_PHOTO }] })));
conn.on('data', (data) => { response += data; });
conn.on('end', () => fs.writeFileSync(process.env.AGY_TEST_PROBE, response));
conn.on('error', (error) => fs.writeFileSync(process.env.AGY_TEST_PROBE, JSON.stringify({ error: error.message })));
`);
  fs.chmodSync(fakeAgent, 0o700);
  const envFile = path.join(home, '.env');
  fs.writeFileSync(envFile, `DEFAULT_AGENT=claude\nCLAUDE_BIN=${fakeAgent}\n`);
  const child = spawn(process.execPath, [botPath], {
    cwd: home,
    env: { HOME: home, TMPDIR: privateTmp(home), PATH: process.env.PATH, AGY_WORKER_MODE: '1', AGY_ADMIN_MODE: '1',
      AGY_ADMIN_ENV_FILE: envFile, AGY_BOT_DATA_DIR: data, OWNER_ID: '123', PROJECTS_DIR: projects,
      DEFAULT_AGENT: 'claude', AGY_TEST_PHOTO: photo, AGY_TEST_PROBE: probe },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill();
      await exited;
    }
    fs.rmSync(home, { recursive: true, force: true });
  });
  let stderr = '';
  let uploaded = false;
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.on('message', (request) => {
    if (request.type !== 'request') return;
    if (request.method === 'sendPhoto') {
      uploaded = true;
      assert.equal(request.payload.filename, 'photo.png');
      setTimeout(() => child.send({ type: 'response', id: request.id, result: { ok: true, result: { message_id: 42 } } }), 100);
      return;
    }
    child.send({ type: 'response', id: request.id, result: { ok: true, result: { message_id: 41 } } });
  });
  child.send({ type: 'update', update: { message: { chat: { id: 123, type: 'private' }, from: { id: 123 }, text: 'send photo', message_id: 1 } } });
  await waitUntil(child, () => readJson(probe), () => stderr);
  assert.equal(uploaded, true, stderr);
  assert.deepEqual(readJson(probe), {
    ok: true, status: 'delivered', sent: [{ index: 0, name: 'photo.png', messageId: 42 }], failed: [],
  });
});

test('a client that leaves the agent file socket before the reply does not end the worker', ADMIN_ONLY, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-epipe-test-'));
  const data = path.join(home, 'data');
  fs.mkdirSync(data);
  const envFile = path.join(home, '.env');
  fs.writeFileSync(envFile, '');
  const child = spawn(process.execPath, [botPath], {
    cwd: home,
    env: { HOME: home, PATH: process.env.PATH, AGY_WORKER_MODE: '1', AGY_ADMIN_MODE: '1', AGY_ADMIN_ENV_FILE: envFile,
      AGY_BOT_DATA_DIR: data, OWNER_ID: '123', PROJECTS_DIR: home },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill('SIGKILL');
      await exited;
    }
    fs.rmSync(home, { recursive: true, force: true });
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const socket = path.join(data, 'agent-files.sock');
  const ask = () => new Promise((resolve, reject) => {
    let response = '';
    const conn = net.createConnection(socket, () => conn.end('{"token":"none"}'));
    conn.on('data', (chunk) => { response += chunk; });
    conn.on('end', () => resolve(response));
    conn.on('error', reject);
  });
  let first = null;
  for (let i = 0; i < 500 && first === null && child.exitCode === null; i++) {
    first = await ask().catch(() => null);
    if (first === null) await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(first, stderr);
  // the worker is frozen until the client is gone, so its reply is certain to hit a closed socket
  child.kill('SIGSTOP');
  await new Promise((resolve, reject) => {
    const conn = net.createConnection(socket, () => conn.end('{"token":"none"}', () => { conn.destroy(); resolve(); }));
    conn.on('error', reject);
  });
  child.kill('SIGCONT');
  for (let i = 0; i < 200 && child.exitCode === null && !stderr.includes('Agent file socket connection: EPIPE'); i++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(child.exitCode, null, stderr);
  assert.match(await ask(), /No active Telegram route/, stderr);
});

test('worker sends both photos in a Telegram album to one Codex task', ADMIN_ONLY, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-album-test-'));
  const projects = path.join(home, 'projects');
  const data = path.join(home, 'data');
  const captured = path.join(home, 'args.jsonl');
  const fakeAgent = path.join(home, 'fake-codex.mjs');
  fs.mkdirSync(projects);
  fs.mkdirSync(data);
  fs.writeFileSync(fakeAgent, `#!/usr/bin/env node
import fs from 'node:fs';
if (process.argv[2] === 'app-server') process.exit(0); // the bot asks the CLI for the quota window
fs.appendFileSync(process.env.AGY_TEST_ARGS, JSON.stringify(process.argv.slice(2)) + '\\n');
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'test-album-thread' }));
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Both pictures received' } }));
console.log(JSON.stringify({ type: 'turn.completed' }));
`);
  fs.chmodSync(fakeAgent, 0o700);
  const envFile = path.join(home, '.env');
  fs.writeFileSync(envFile, `DEFAULT_AGENT=codex\nCODEX_BIN=${fakeAgent}\n`);
  const child = spawn(process.execPath, [botPath], {
    cwd: home,
    env: { HOME: home, TMPDIR: privateTmp(home), PATH: process.env.PATH, AGY_WORKER_MODE: '1', AGY_ADMIN_MODE: '1',
      AGY_ADMIN_ENV_FILE: envFile, AGY_BOT_DATA_DIR: data, OWNER_ID: '123', PROJECTS_DIR: projects,
      DEFAULT_AGENT: 'codex', AGY_TEST_ARGS: captured },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill();
      await exited;
    }
    fs.rmSync(home, { recursive: true, force: true });
  });
  let errors = '';
  const requests = [];
  child.stderr.on('data', (chunk) => { errors += chunk; });
  child.on('message', (request) => {
    if (request.type !== 'request') return;
    requests.push({ method: request.method, payload: request.payload });
    if (request.method === 'downloadFile') {
      child.send({ type: 'response', id: request.id,
        result: Buffer.from(request.payload.file_path.includes('first') ? 'first photo' : 'second photo').toString('base64') });
      return;
    }
    const result = request.method === 'getFile'
      ? { file_path: `photos/${request.payload.file_id}.jpg` }
      : { message_id: 50 };
    child.send({ type: 'response', id: request.id, result: { ok: true, result } });
  });
  const update = (id, fileId, caption = '') => child.send({ type: 'update', update: { message: {
    chat: { id: 123, type: 'private' }, from: { id: 123 }, message_id: id,
    media_group_id: 'album-1', photo: [{ file_id: `${fileId}-small` }, { file_id: fileId }], caption,
  } } });
  update(1, 'first', 'Compare both pictures');
  update(2, 'second');
  await waitUntil(child, () => fs.readFileSync(captured, 'utf8').endsWith('\n'), () => `${errors}\n${JSON.stringify(requests)}`);
  const args = JSON.parse(fs.readFileSync(captured, 'utf8').trim());
  const prompt = args[args.indexOf('--image') - 1];
  const imagePaths = args.slice(args.indexOf('--image') + 1);
  assert.equal(imagePaths.length, 2);
  assert.notEqual(imagePaths[0], imagePaths[1]);
  assert.match(prompt, /Compare both pictures/);
  assert.match(prompt, /2 attachments/);
  assert.deepEqual(imagePaths.map((file) => fs.readFileSync(file, 'utf8')), ['first photo', 'second photo']);
  await new Promise((resolve) => setTimeout(resolve, 900));
  assert.equal(fs.readFileSync(captured, 'utf8').trim().split('\n').length, 1);
});

test('loop schedules another pass without a message and stops explicitly', { skip: process.getuid?.() !== 0 }, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-loop-test-'));
  const projects = path.join(home, 'projects');
  const data = path.join(home, 'data');
  const runs = path.join(home, 'runs.txt');
  const fakeAgent = path.join(home, 'fake-agent.mjs');
  fs.mkdirSync(projects);
  fs.mkdirSync(data);
  fs.writeFileSync(fakeAgent, `#!/usr/bin/env node
import fs from 'node:fs';
fs.appendFileSync(process.env.AGY_TEST_RUNS, 'run\\n');
console.log(JSON.stringify({ type: 'result', session_id: 'test-loop-session', result: 'One verified step completed', is_error: false }));
`);
  fs.chmodSync(fakeAgent, 0o700);
  const envFile = path.join(home, '.env');
  fs.writeFileSync(envFile, `DEFAULT_AGENT=claude\nCLAUDE_BIN=${fakeAgent}\n`);
  const child = spawn(process.execPath, [botPath], {
    cwd: home,
    env: { HOME: home, TMPDIR: privateTmp(home), PATH: process.env.PATH, AGY_WORKER_MODE: '1', AGY_ADMIN_MODE: '1',
      AGY_ADMIN_ENV_FILE: envFile, AGY_BOT_DATA_DIR: data, OWNER_ID: '123', PROJECTS_DIR: projects,
      DEFAULT_AGENT: 'claude', AGY_TEST_RUNS: runs },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill();
      await exited;
    }
    fs.rmSync(home, { recursive: true, force: true });
  });
  let stderr = '';
  let responseId = 100;
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.on('message', (request) => {
    if (request.type === 'request') child.send({ type: 'response', id: request.id,
      result: { ok: true, result: { message_id: responseId++ } } });
  });
  const stateFile = path.join(data, 'state.json');
  const update = (text, id) => child.send({ type: 'update', update: { message: {
    chat: { id: 123, type: 'private' }, from: { id: 123 }, text, message_id: id,
  } } });
  const waitFor = (condition) => waitUntil(child, condition, () => stderr || 'Loop did not progress');
  update('/loop migrate all mechanics', 1);
  await waitFor(() => fs.existsSync(runs) && fs.readFileSync(runs, 'utf8').trim().split('\n').length >= 1);
  await waitFor(() => JSON.parse(fs.readFileSync(stateFile, 'utf8')).loops['dm:123:_root:claude:' + projects]?.runCount === 1);
  await waitFor(() => fs.readFileSync(runs, 'utf8').trim().split('\n').length >= 2);
  update('/loop stop', 2);
  await waitFor(() => Object.keys(JSON.parse(fs.readFileSync(stateFile, 'utf8')).loops).length === 0);
  assert.equal(fs.readFileSync(runs, 'utf8').trim().split('\n').length, 2);
});

test('loop resumes the session produced by a job already in progress', ADMIN_ONLY, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-loop-resume-test-'));
  const projects = path.join(home, 'projects');
  const data = path.join(home, 'data');
  const runs = path.join(home, 'runs.txt');
  const fakeAgent = path.join(home, 'fake-agent.mjs');
  fs.mkdirSync(projects);
  fs.mkdirSync(data);
  fs.writeFileSync(fakeAgent, `#!/usr/bin/env node
import fs from 'node:fs';
const previous = fs.existsSync(process.env.AGY_TEST_RUNS) ? fs.readFileSync(process.env.AGY_TEST_RUNS, 'utf8').trim().split('\\n').length : 0;
fs.appendFileSync(process.env.AGY_TEST_RUNS, JSON.stringify(process.argv.slice(2)) + '\\n');
if (!previous) await new Promise((resolve) => setTimeout(resolve, 300));
console.log(JSON.stringify({ type: 'result', session_id: 'session-after-first', result: 'Step completed', is_error: false }));
`);
  fs.chmodSync(fakeAgent, 0o700);
  const envFile = path.join(home, '.env');
  fs.writeFileSync(envFile, `DEFAULT_AGENT=claude\nCLAUDE_BIN=${fakeAgent}\n`);
  const child = spawn(process.execPath, [botPath], {
    cwd: home,
    env: { HOME: home, TMPDIR: privateTmp(home), PATH: process.env.PATH, AGY_WORKER_MODE: '1', AGY_ADMIN_MODE: '1',
      AGY_ADMIN_ENV_FILE: envFile, AGY_BOT_DATA_DIR: data, OWNER_ID: '123', PROJECTS_DIR: projects,
      DEFAULT_AGENT: 'claude', AGY_TEST_RUNS: runs },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill();
      await exited;
    }
    fs.rmSync(home, { recursive: true, force: true });
  });
  let errors = '';
  child.stderr.on('data', (chunk) => { errors += chunk; });
  child.on('message', (request) => {
    if (request.type === 'request') child.send({ type: 'response', id: request.id,
      result: { ok: true, result: { message_id: 100 } } });
  });
  const update = (text, id) => child.send({ type: 'update', update: { message: {
    chat: { id: 123, type: 'private' }, from: { id: 123 }, text, message_id: id,
  } } });
  const waitFor = (condition) => waitUntil(child, condition, () => errors || 'Loop did not resume the active session');
  update('Start task', 1);
  await waitFor(() => fs.existsSync(runs));
  update('/loop continue task', 2);
  await waitFor(() => fs.readFileSync(runs, 'utf8').trim().split('\n').length >= 2);
  const args = JSON.parse(fs.readFileSync(runs, 'utf8').trim().split('\n')[1]);
  assert.equal(args[args.indexOf('--resume') + 1], 'session-after-first');
  update('/loop stop', 3);
});

test('agent jobs run below the worker CPU priority', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-priority-test-'));
  const projects = path.join(home, 'projects');
  const data = path.join(home, '.local', 'share', 'agy-bot');
  const probe = path.join(home, 'priority');
  const bin = path.join(home, 'fake-agy');
  fs.mkdirSync(path.join(projects, 'demo'), { recursive: true });
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'state.json'), JSON.stringify({ onboarding: { step: 'done' } }));
  fs.writeFileSync(bin, '#!/usr/bin/env node\n' +
    'const os = require("node:os"); const fs = require("node:fs");\n' +
    'fs.writeFileSync(process.env.AGY_NICE_PROBE, String(os.getPriority()));\n' +
    'process.stdout.write(JSON.stringify({event:"result",result:{response:"ok",status:"SUCCESS"}})+"\\n");\n',
  { mode: 0o700 });
  const child = spawn(process.execPath, [botPath], {
    cwd: home,
    env: { HOME: home, TMPDIR: privateTmp(home), PATH: process.env.PATH, AGY_WORKER_MODE: '1', OWNER_ID: '123',
      PROJECTS_DIR: projects, DEFAULT_PROJECT: 'demo', DEFAULT_AGENT: 'agy', AGY_BIN: bin, AGY_NICE_PROBE: probe },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill();
      await exited;
    }
    fs.rmSync(home, { recursive: true, force: true });
  });
  let stderr = '';
  child.stderr.on('data', (buffer) => { stderr += buffer; });
  child.on('message', (request) => {
    if (request.type === 'request') child.send({ type: 'response', id: request.id, result: { ok: true, result: { message_id: 2 } } }, () => {}); // the bot may already be stopping
  });
  child.send({ type: 'update', update: { message: { chat: { id: 123, type: 'private' },
    from: { id: 123 }, text: 'Check', message_id: 1 } } });
  await waitUntil(child, () => fs.readFileSync(probe, 'utf8') !== '', () => stderr);
  assert.equal(Number(fs.readFileSync(probe, 'utf8')), Math.min(19, os.getPriority() + 10), stderr);
});

test('worker retries Telegram rate limits after retry_after', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-worker-retry-'));
  const projects = path.join(home, 'projects');
  fs.mkdirSync(projects);
  const child = spawn(process.execPath, [botPath], {
    cwd: home,
    env: { HOME: home, TMPDIR: privateTmp(home), PATH: process.env.PATH, AGY_WORKER_MODE: '1', OWNER_ID: '123', PROJECTS_DIR: projects, DEFAULT_AGENT: 'claude' },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill();
      await exited;
    }
    fs.rmSync(home, { recursive: true, force: true });
  });
  const first = requestFor(child);
  child.send({ type: 'update', update: { message: { chat: { id: 123, type: 'private' }, from: { id: 123 }, text: '/start', message_id: 1 } } });
  const request = await first;
  assert.equal(request.method, 'sendMessage');
  const retried = requestFor(child);
  const started = Date.now();
  child.send({ type: 'response', id: request.id, result: { ok: false, error_code: 429,
    description: 'Too Many Requests', parameters: { retry_after: 1 } } });
  const retry = await retried;
  assert.equal(retry.method, 'sendMessage');
  assert.deepEqual(retry.payload, request.payload);
  assert.ok(Date.now() - started >= 1000);
  child.send({ type: 'response', id: retry.id, result: { ok: true, result: { message_id: 2 } } });
});

test('callback acknowledgement bypasses message rate-limit backoff', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-callback-priority-test-'));
  const projects = path.join(home, 'projects');
  fs.mkdirSync(projects);
  const child = spawn(process.execPath, [botPath], {
    cwd: home,
    env: { HOME: home, TMPDIR: privateTmp(home), PATH: process.env.PATH, AGY_WORKER_MODE: '1', OWNER_ID: '123',
      PROJECTS_DIR: projects, DEFAULT_AGENT: 'agy' },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill();
      await exited;
    }
    fs.rmSync(home, { recursive: true, force: true });
  });
  const pending = requestFor(child);
  child.send({ type: 'update', update: { message: { chat: { id: 123, type: 'private' },
    from: { id: 123 }, text: '/start', message_id: 1 } } });
  const first = await pending;
  assert.equal(first.method, 'sendMessage');
  const next = requestFor(child);
  child.send({ type: 'response', id: first.id, result: { ok: false, error_code: 429,
    description: 'Too Many Requests', parameters: { retry_after: 1 } } });
  child.send({ type: 'update', update: { callback_query: { id: 'test-callback', from: { id: 123 },
    data: 'ob:free', message: { chat: { id: 123, type: 'private' }, message_id: 2 } } } });
  const acknowledgement = await next;
  assert.equal(acknowledgement.method, 'answerCallbackQuery');
  const retryPending = requestFor(child);
  child.send({ type: 'response', id: acknowledgement.id, result: { ok: true, result: true } });
  let retry = await retryPending;
  while (retry.method !== 'sendMessage') {
    const following = requestFor(child);
    child.send({ type: 'response', id: retry.id, result: { ok: true, result: { message_id: 3 } } });
    retry = await following;
  }
  child.send({ type: 'response', id: retry.id, result: { ok: true, result: { message_id: 3 } } });
});

test('trusted admin worker retains its personal state and forum chat', { skip: process.getuid?.() !== 0 }, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-admin-test-'));
  const data = path.join(home, 'data');
  const projects = path.join(home, 'projects');
  fs.mkdirSync(data, { mode: 0o700 });
  fs.mkdirSync(projects, { mode: 0o700 });
  fs.writeFileSync(path.join(home, '.env'), 'DEFAULT_AGENT=claude\n', { mode: 0o600 });
  fs.writeFileSync(path.join(data, 'state.json'), JSON.stringify({ currentProject: '_root', currentAgent: 'claude' }), { mode: 0o600 });
  const child = spawn(process.execPath, [botPath], {
    cwd: home,
    env: { HOME: home, TMPDIR: privateTmp(home), PATH: process.env.PATH, AGY_WORKER_MODE: '1', AGY_ADMIN_MODE: '1',
      AGY_ADMIN_ENV_FILE: path.join(home, '.env'), AGY_BOT_DATA_DIR: data,
      OWNER_ID: '123', PROJECTS_DIR: projects, DEFAULT_AGENT: 'claude' },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill();
      await exited;
    }
    fs.rmSync(home, { recursive: true, force: true });
  });
  const pending = requestFor(child);
  child.send({ type: 'update', update: { message: { chat: { id: -987, type: 'supergroup', is_forum: true },
    from: { id: 123 }, text: '/start', message_id: 1, is_topic_message: true, message_thread_id: 10 } } });
  const request = await pending;
  assert.equal(request.method, 'sendMessage');
  assert.equal(request.payload.chat_id, -987);
  assert.equal(request.payload.message_thread_id, 10);
  assert.equal(fs.existsSync(path.join(data, 'state.json')), true);
  child.send({ type: 'response', id: request.id, result: { ok: true, result: { message_id: 2 } } });
  const acknowledgementPending = requestFor(child);
  child.send({ type: 'update', update: { callback_query: { id: 'topic-menu', from: { id: 123 }, data: 'menu',
    message: { chat: { id: -987, type: 'supergroup', is_forum: true }, message_id: 2,
      is_topic_message: true, message_thread_id: 10 } } } });
  const acknowledgement = await acknowledgementPending;
  assert.equal(acknowledgement.method, 'answerCallbackQuery');
  const editPending = requestFor(child);
  child.send({ type: 'response', id: acknowledgement.id, result: { ok: true, result: true } });
  const edit = await editPending;
  assert.equal(edit.method, 'editMessageText');
  assert.equal(edit.payload.chat_id, -987);
  child.send({ type: 'response', id: edit.id, result: { ok: true, result: { message_id: 2 } } });
});

test('closing and deleting topics clean only their owned worktrees', { skip: process.getuid?.() !== 0 }, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-topic-test-'));
  const projects = path.join(home, 'projects');
  const repo = path.join(projects, 'demo');
  fs.mkdirSync(repo, { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'file.txt'), 'initial\n');
  git('add', 'file.txt');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'initial');
  const data = path.join(home, 'data');
  fs.mkdirSync(data);
  fs.writeFileSync(path.join(home, '.env'), 'DEFAULT_AGENT=claude\n');
  const child = spawn(process.execPath, [botPath], {
    cwd: home,
    env: { HOME: home, TMPDIR: privateTmp(home), PATH: process.env.PATH, AGY_WORKER_MODE: '1', AGY_ADMIN_MODE: '1',
      AGY_ADMIN_ENV_FILE: path.join(home, '.env'), AGY_BOT_DATA_DIR: data, OWNER_ID: '123',
      PROJECTS_DIR: projects, DEFAULT_PROJECT: 'demo', DEFAULT_AGENT: 'claude' },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill();
      await exited;
    }
    fs.rmSync(home, { recursive: true, force: true });
  });
  let stderr = '';
  let nextThread = 20;
  const requests = [];
  child.stderr.on('data', (buf) => { stderr += buf; });
  child.on('message', (request) => {
    if (request.type !== 'request') return;
    requests.push(request.method);
    const result = request.method === 'createForumTopic' ? { message_thread_id: nextThread++ } :
      request.method === 'sendMessage' ? { message_id: 100 } : true;
    child.send({ type: 'response', id: request.id, result: { ok: true, result } });
  });
  const stateFile = path.join(data, 'state.json');
  const context = (thread) => fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')).contexts[`-987:${thread}`] : null;
  const message = (text) => ({ type: 'update', update: { message: {
    chat: { id: -987, type: 'supergroup', is_forum: true }, from: { id: 123 },
    text, message_id: 1, is_topic_message: true, message_thread_id: 10,
  } } });
  const callback = (thread, action) => ({ type: 'update', update: { callback_query: {
    id: `cb-${thread}-${action}`, from: { id: 123 }, data: action,
    message: { message_id: 100, chat: { id: -987, type: 'supergroup', is_forum: true },
      is_topic_message: true, message_thread_id: thread },
  } } });
  const until = (condition) => waitUntil(child, condition, () => `${stderr} Requests: ${requests.join(',')}`);
  await until(() => fs.existsSync(stateFile));
  child.send(message('/parallel first'));
  await until(() => context(20)?.ownedWorktrees?.length === 1);
  const first = context(20).workdir;
  assert.ok(fs.existsSync(first));
  child.send(callback(20, 'topic_close'));
  await until(() => context(20)?.closed && !fs.existsSync(first));
  child.send(callback(20, 'topic_reopen'));
  await until(() => context(20)?.closed === false);
  child.send(message('/parallel second'));
  await until(() => context(21)?.ownedWorktrees?.length === 1);
  const second = context(21).workdir;
  fs.writeFileSync(path.join(second, 'unsaved.txt'), 'keep\n');
  child.send(callback(21, 'topic_del_yes'));
  await until(() => !context(21));
  assert.ok(fs.existsSync(path.join(second, 'unsaved.txt')));
  assert.ok(JSON.parse(fs.readFileSync(stateFile, 'utf8')).pendingWorktreeCleanup['-987:21']?.length);
  child.send(message('/parallel third'));
  await until(() => context(22)?.ownedWorktrees?.length === 1);
  const third = context(22).workdir;
  child.send(callback(22, 'topic_del_yes'));
  await until(() => !context(22) && !fs.existsSync(third) &&
    JSON.parse(fs.readFileSync(stateFile, 'utf8')).pendingWorktreeCleanup['-987:22'] === undefined);
});

test('topic worktree removal preserves local files and removes only clean registered copies', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-worktree-test-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const repo = path.join(home, 'repo');
  const projects = path.join(home, 'projects');
  fs.mkdirSync(repo);
  fs.mkdirSync(projects);
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
  git(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'cache/\n');
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'initial\n');
  git(repo, 'add', '.gitignore', 'tracked.txt');
  git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'initial');
  useWorktreesRoot(t, path.join(home, 'wt'));
  const dir = await createTopicWorktree(repo, projects, 'demo');
  assert.ok(dir.startsWith(path.join(fs.realpathSync(home), 'wt')));
  assert.ok(worktreeList(repo).some((tree) => tree.dir === dir));
  fs.writeFileSync(path.join(dir, 'tracked.txt'), 'modified\n');
  assert.match(removeTopicWorktree(repo, dir), /uncommitted/);
  assert.ok(fs.existsSync(dir));
  fs.writeFileSync(path.join(dir, 'tracked.txt'), 'initial\n');
  fs.writeFileSync(path.join(dir, 'untracked.txt'), 'keep\n');
  assert.match(removeTopicWorktree(repo, dir), /untracked/);
  fs.unlinkSync(path.join(dir, 'untracked.txt'));
  fs.mkdirSync(path.join(dir, 'cache'));
  fs.writeFileSync(path.join(dir, 'cache', 'build.txt'), 'keep\n');
  assert.match(removeTopicWorktree(repo, dir), /ignored files/);
  fs.unlinkSync(path.join(dir, 'cache', 'build.txt'));
  fs.rmdirSync(path.join(dir, 'cache'));
  const busy = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { cwd: dir, stdio: 'ignore' });
  await new Promise((resolve) => busy.once('spawn', resolve));
  assert.match(removeTopicWorktree(repo, dir), /in use by a process/);
  const exited = new Promise((resolve) => busy.once('exit', resolve));
  busy.kill();
  await exited;
  const branch = git(dir, 'branch', '--show-current');
  assert.equal(removeTopicWorktree(repo, dir), null);
  assert.equal(fs.existsSync(dir), false);
  assert.equal(removeTopicWorktree(repo, dir), null);
  assert.equal(git(repo, 'branch', '--list', branch), branch);
});

test('worker disables Claude WebSearch only when routed through a local cc-switch proxy', ADMIN_ONLY, async (t) => {
  const runOnce = async (useLocalProxy) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ccswitch-test-'));
    const projects = path.join(home, 'projects');
    const data = path.join(home, 'data');
    const captured = path.join(home, 'args.json');
    const fakeClaude = path.join(home, 'fake-claude.mjs');
    fs.mkdirSync(projects);
    fs.mkdirSync(data);
    if (useLocalProxy) {
      fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
      fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({
        env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:15721', ANTHROPIC_AUTH_TOKEN: 'PROXY_MANAGED' },
      }));
    }
    fs.writeFileSync(fakeClaude, `#!/usr/bin/env node
import fs from 'node:fs';
fs.writeFileSync(process.env.AGY_TEST_ARGS, JSON.stringify(process.argv.slice(2)));
console.log(JSON.stringify({ type: 'result', session_id: 'cc-test-session', result: 'ok', is_error: false }));
`, { mode: 0o700 });
    const envFile = path.join(home, '.env');
    fs.writeFileSync(envFile, `DEFAULT_AGENT=claude\nCLAUDE_BIN=${fakeClaude}\n`);
    const child = spawn(process.execPath, [botPath], {
      cwd: home,
      env: { HOME: home, TMPDIR: privateTmp(home), PATH: process.env.PATH, AGY_WORKER_MODE: '1', AGY_ADMIN_MODE: '1',
        AGY_ADMIN_ENV_FILE: envFile, AGY_BOT_DATA_DIR: data, OWNER_ID: '123', PROJECTS_DIR: projects,
        DEFAULT_AGENT: 'claude', AGY_TEST_ARGS: captured },
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = new Promise((resolve) => child.once('exit', resolve));
        child.kill();
        await exited;
      }
      fs.rmSync(home, { recursive: true, force: true });
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('message', (request) => {
      if (request.type === 'request') child.send({ type: 'response', id: request.id, result: { ok: true, result: { message_id: 10 } } });
    });
    child.send({ type: 'update', update: { message: { chat: { id: 123, type: 'private' }, from: { id: 123 }, text: 'check', message_id: 1 } } });
    await waitUntil(child, () => readJson(captured), () => stderr || 'fake claude was not invoked');
    return readJson(captured);
  };

  const proxiedArgs = await runOnce(true);
  assert.equal(proxiedArgs[proxiedArgs.indexOf('--disallowedTools') + 1], 'WebSearch,EnterWorktree');
  assert.ok(proxiedArgs.includes('--dangerously-skip-permissions'));

  const directArgs = await runOnce(false);
  assert.equal(directArgs[directArgs.indexOf('--disallowedTools') + 1], 'EnterWorktree');
  assert.ok(directArgs.includes('--append-system-prompt'));
  assert.match(JSON.parse(directArgs[directArgs.indexOf('--settings') + 1]).hooks.PreToolUse[0].hooks[0].command, /worktree-guard\.mjs/);
});

test('CODEX_CLAUDE_PROXY_URL routes codex through Claude Code proxy while keeping claude direct', ADMIN_ONLY, async (t) => {
  const registry = createAgentRegistry({ CODEX_CLAUDE_PROXY_URL: 'http://127.0.0.1:15721' });
  const codex = registry.getExact('codex');
  const claude = registry.getExact('claude');
  assert.equal(codex.claudeFramework, true);
  assert.equal(codex.bin, claude.bin);
  const codexArgs = codex.buildArgs({ prompt: 'hi', model: 'gpt-6-sol' });
  assert.equal(codexArgs[codexArgs.indexOf('--disallowedTools') + 1], 'WebSearch');
  assert.equal(JSON.parse(codexArgs[codexArgs.indexOf('--settings') + 1]).env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:15721');
  assert.equal(codexArgs[codexArgs.indexOf('--model') + 1], 'gpt-6-sol');
  assert.equal(claude.buildArgs({ prompt: 'hi' }).includes('--settings'), false);

  const runAgent = async (defaultAgent) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-codex-claude-proxy-'));
    const projects = path.join(home, 'projects');
    const data = path.join(home, 'data');
    const captured = path.join(home, 'capture.json');
    const fakeClaude = path.join(home, 'fake-claude.mjs');
    fs.mkdirSync(projects);
    fs.mkdirSync(data);
    fs.writeFileSync(fakeClaude, `#!/usr/bin/env node
import fs from 'node:fs';
fs.writeFileSync(process.env.AGY_TEST_CAPTURE, JSON.stringify({
  args: process.argv.slice(2),
  env: {
    ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL || null,
    ANTHROPIC_AUTH_TOKEN: process.env.ANTHROPIC_AUTH_TOKEN || null,
    CLAUDE_CODE_OAUTH_TOKEN: process.env.CLAUDE_CODE_OAUTH_TOKEN || null,
  },
}));
console.log(JSON.stringify({ type: 'result', session_id: 'proxy-test-session', result: 'ok', is_error: false }));
`, { mode: 0o700 });
    const envFile = path.join(home, '.env');
    fs.writeFileSync(envFile, [
      `DEFAULT_AGENT=${defaultAgent}`,
      `CLAUDE_BIN=${fakeClaude}`,
      'CLAUDE_CODE_OAUTH_TOKEN=test-anthropic-oauth',
      'CODEX_CLAUDE_PROXY_URL=http://127.0.0.1:15721',
    ].join('\n') + '\n');
    const child = spawn(process.execPath, [botPath], {
      cwd: home,
      env: { HOME: home, TMPDIR: privateTmp(home), PATH: process.env.PATH, AGY_WORKER_MODE: '1', AGY_ADMIN_MODE: '1',
        AGY_ADMIN_ENV_FILE: envFile, AGY_BOT_DATA_DIR: data, OWNER_ID: '123', PROJECTS_DIR: projects,
        DEFAULT_AGENT: defaultAgent, AGY_TEST_CAPTURE: captured },
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = new Promise((resolve) => child.once('exit', resolve));
        child.kill();
        await exited;
      }
      fs.rmSync(home, { recursive: true, force: true });
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('message', (request) => {
      if (request.type === 'request') child.send({ type: 'response', id: request.id, result: { ok: true, result: { message_id: 10 } } });
    });
    child.send({ type: 'update', update: { message: { chat: { id: 123, type: 'private' }, from: { id: 123 }, text: 'hello', message_id: 1 } } });
    await waitUntil(child, () => readJson(captured), () => stderr || 'fake claude was not invoked');
    return readJson(captured);
  };

  const codexRun = await runAgent('codex');
  assert.equal(codexRun.args[codexRun.args.indexOf('--disallowedTools') + 1], 'EnterWorktree,WebSearch');
  assert.equal(JSON.parse(codexRun.args[codexRun.args.indexOf('--settings') + 1]).env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:15721');
  assert.equal(codexRun.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:15721');
  assert.equal(codexRun.env.ANTHROPIC_AUTH_TOKEN, 'PROXY_MANAGED');
  assert.equal(codexRun.env.CLAUDE_CODE_OAUTH_TOKEN, null);

  const claudeRun = await runAgent('claude');
  assert.equal(claudeRun.args[claudeRun.args.indexOf('--disallowedTools') + 1], 'EnterWorktree');
  assert.equal(JSON.parse(claudeRun.args[claudeRun.args.indexOf('--settings') + 1]).env, undefined);
  assert.equal(claudeRun.env.ANTHROPIC_BASE_URL, null);
  assert.equal(claudeRun.env.CLAUDE_CODE_OAUTH_TOKEN, 'test-anthropic-oauth');
});

test('worker with a drain timeout lets the active job finish and persists late messages for recovery', ADMIN_ONLY, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-drain-test-'));
  const projects = path.join(home, 'projects');
  const data = path.join(home, 'data');
  const startedFlag = path.join(home, 'started');
  const releaseFlag = path.join(home, 'release');
  const bgCeilingFile = path.join(home, 'bg-ceiling');
  const fakeClaude = path.join(home, 'fake-claude.mjs');
  fs.mkdirSync(projects);
  fs.mkdirSync(data);
  fs.writeFileSync(fakeClaude, `#!/usr/bin/env node
import fs from 'node:fs';
fs.writeFileSync(process.env.AGY_BG_CEILING_FILE, String(process.env.CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS ?? ''));
fs.writeFileSync(process.env.AGY_STARTED_FLAG, '1');
while (!fs.existsSync(process.env.AGY_RELEASE_FLAG)) {
  await new Promise((r) => setTimeout(r, 25));
}
console.log(JSON.stringify({ type: 'result', session_id: 'drain-session', result: 'Finished cleanly', is_error: false }));
`, { mode: 0o700 });
  const envFile = path.join(home, '.env');
  fs.writeFileSync(envFile, `DEFAULT_AGENT=claude\nCLAUDE_BIN=${fakeClaude}\n`);
  const child = spawn(process.execPath, [botPath], {
    cwd: home,
    env: { HOME: home, TMPDIR: privateTmp(home), PATH: process.env.PATH, AGY_WORKER_MODE: '1', AGY_ADMIN_MODE: '1',
      AGY_ADMIN_ENV_FILE: envFile, AGY_BOT_DATA_DIR: data, OWNER_ID: '123', PROJECTS_DIR: projects,
      DEFAULT_AGENT: 'claude', AGY_STARTED_FLAG: startedFlag, AGY_RELEASE_FLAG: releaseFlag,
      AGY_BG_CEILING_FILE: bgCeilingFile, AGY_DRAIN_TIMEOUT_MS: '600000' },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill();
      await exited;
    }
    fs.rmSync(home, { recursive: true, force: true });
  });
  let stderr = '';
  let drainedSent = false;
  const sentTexts = [];
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.on('message', (message) => {
    if (message?.type === 'drained') { drainedSent = true; return; }
    if (message?.type !== 'request') return;
    if (message.payload?.text) sentTexts.push(message.payload.text);
    if (message.payload?.rich_message?.markdown) sentTexts.push(message.payload.rich_message.markdown);
    child.send({ type: 'response', id: message.id, result: { ok: true, result: { message_id: 10 } } });
  });
  child.send({ type: 'update', update: { message: { chat: { id: 123, type: 'private' }, from: { id: 123 }, text: 'long task', message_id: 1 } } });
  await waitUntil(child, () => fs.existsSync(startedFlag), () => stderr || 'fake claude never started');
  assert.equal(fs.readFileSync(bgCeilingFile, 'utf8'), '0');
  // Trigger graceful drain while the job is still running.
  child.send({ type: 'drain' });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(child.exitCode, null, 'Worker must NOT exit while job is active');
  // A follow-up message arriving during drain should be persisted in state.json without killing or launching yet.
  child.send({ type: 'update', update: { message: { chat: { id: 123, type: 'private' }, from: { id: 123 }, text: 'after restart', message_id: 2 } } });
  await waitUntil(child, () => sentTexts.some((t) => t.includes('The bot is restarting')), () => `Missing drain notice: ${JSON.stringify(sentTexts)}`);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(child.exitCode, null, 'Worker must still wait for active job');
  // Allow the active job to finish and verify final reply + clean drain exit.
  const exited = new Promise((resolve) => child.once('exit', resolve));
  fs.writeFileSync(releaseFlag, '1');
  const code = await exited;
  assert.equal(code, 0, stderr);
  assert.equal(drainedSent, true);
  assert.ok(sentTexts.some((t) => t.includes('Finished cleanly')), `Missing final reply: ${JSON.stringify(sentTexts)}`);
  assert.ok(sentTexts.some((t) => t.includes('The bot is restarting')), `Missing drain notice: ${JSON.stringify(sentTexts)}`);
  const saved = JSON.parse(fs.readFileSync(path.join(data, 'state.json'), 'utf8'));
  const pendingQueued = Object.values(saved.jobs || {}).flatMap((j) => j.queued || []);
  assert.ok(pendingQueued.some((task) => task.prompt === 'after restart'), `Queued task not persisted: ${JSON.stringify(saved.jobs)}`);
});

test('worker restarts immediately on drain by default and keeps active jobs for recovery', ADMIN_ONLY, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-drain-timeout-test-'));
  const projects = path.join(home, 'projects');
  const data = path.join(home, 'data');
  const startedFlag = path.join(home, 'started');
  const fakeClaude = path.join(home, 'fake-claude.mjs');
  fs.mkdirSync(projects);
  fs.mkdirSync(data);
  fs.writeFileSync(fakeClaude, `#!/usr/bin/env node
import fs from 'node:fs';
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'timeout-session' }));
fs.writeFileSync(process.env.AGY_STARTED_FLAG, '1');
setInterval(() => {}, 1000);
`, { mode: 0o700 });
  const envFile = path.join(home, '.env');
  fs.writeFileSync(envFile, `DEFAULT_AGENT=claude\nCLAUDE_BIN=${fakeClaude}\n`);
  const child = spawn(process.execPath, [botPath], {
    cwd: home,
    env: { HOME: home, TMPDIR: privateTmp(home), PATH: process.env.PATH, AGY_WORKER_MODE: '1', AGY_ADMIN_MODE: '1',
      AGY_ADMIN_ENV_FILE: envFile, AGY_BOT_DATA_DIR: data, OWNER_ID: '123', PROJECTS_DIR: projects,
      DEFAULT_AGENT: 'claude', AGY_STARTED_FLAG: startedFlag },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill();
      await exited;
    }
    fs.rmSync(home, { recursive: true, force: true });
  });
  let stderr = '';
  const sentTexts = [];
  const events = [];
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.on('message', (message) => {
    if (message?.type === 'drainSummary') events.push('interrupt');
    if (message?.type !== 'request') return;
    if (message.payload?.text) sentTexts.push(message.payload.text);
    if (message.payload?.text?.includes('The bot is restarting')) events.push('queued-notice');
    child.send({ type: 'response', id: message.id, result: { ok: true, result: { message_id: 10 } } });
  });
  child.send({ type: 'update', update: { message: { chat: { id: 123, type: 'private' }, from: { id: 123 }, text: 'endless task', message_id: 1 } } });
  await waitUntil(child, () => fs.existsSync(startedFlag), () => stderr || 'fake claude never started');
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.send({ type: 'drain' });
  // "Immediately" is checked by order, not by a stopwatch: with no drain timeout the interrupt is reported while the
  // drain message itself is handled, so it comes before anything the worker says about the next update.
  child.send({ type: 'update', update: { message: { chat: { id: 123, type: 'private' }, from: { id: 123 }, text: 'too late', message_id: 2 } } });
  const hung = setTimeout(() => child.kill('SIGKILL'), HANG_GUARD_MS);
  const code = await exited;
  clearTimeout(hung);
  assert.equal(code, 0, `Worker did not exit after drain timeout: ${stderr}`);
  assert.equal(events[0], 'interrupt', `Worker waited instead of interrupting: ${JSON.stringify(events)}`);
  assert.ok(sentTexts.some((t) => t.includes('Bot restart')), `Missing interrupt notice: ${JSON.stringify(sentTexts)}`);
  const saved = JSON.parse(fs.readFileSync(path.join(data, 'state.json'), 'utf8'));
  const active = Object.values(saved.jobs || {}).map((j) => j.active).filter(Boolean);
  assert.ok(active.some((task) => task.prompt === 'endless task'), `Active job not kept for recovery: ${JSON.stringify(saved.jobs)}`);
});

test('worker injects follow-up and steer messages over live stdin without killing background subagents', ADMIN_ONLY, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-live-stdin-test-'));
  const projects = path.join(home, 'projects');
  const data = path.join(home, 'data');
  const logFile = path.join(home, 'claude-events.jsonl');
  const finishBgFlag = path.join(home, 'finish-bg');
  const fakeClaude = path.join(home, 'fake-claude-live.mjs');
  fs.mkdirSync(projects);
  fs.mkdirSync(data);
  fs.writeFileSync(fakeClaude, `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';
const log = (o) => fs.appendFileSync(process.env.AGY_LIVE_LOG, JSON.stringify(o) + '\\n');
let killed = false;
process.on('SIGTERM', () => { killed = true; log({ event: 'sigterm' }); process.exit(143); });
let turn = 0;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  turn++;
  log({ event: 'stdin', turn, uuid: msg.uuid, text: msg.message?.content });
  // Replay user message with same uuid just like Claude Code --replay-user-messages
  console.log(JSON.stringify({ type: 'user', uuid: msg.uuid, isReplay: true, session_id: 'live-sess-1', message: msg.message }));
  if (turn === 1) {
    console.log(JSON.stringify({ type: 'system', subtype: 'background_tasks_changed', session_id: 'live-sess-1', tasks: [{ task_id: 'bg-frontend-1', description: 'frontend' }] }));
    console.log(JSON.stringify({ type: 'system', subtype: 'task_started', session_id: 'live-sess-1', task_id: 'bg-frontend-1', tool_use_id: 'tu_fe' }));
    console.log(JSON.stringify({ type: 'assistant', session_id: 'live-sess-1', message: { content: [{ type: 'text', text: 'Questions 1, 2, 3?' }] } }));
    console.log(JSON.stringify({ type: 'result', session_id: 'live-sess-1', result: 'Questions 1, 2, 3?', is_error: false }));
  } else if (turn === 2) {
    console.log(JSON.stringify({ type: 'assistant', session_id: 'live-sess-1', message: { content: [{ type: 'text', text: 'Got your answers while frontend still runs!' }] } }));
    console.log(JSON.stringify({ type: 'result', session_id: 'live-sess-1', result: 'Got your answers while frontend still runs!', is_error: false }));
    const poll = setInterval(() => {
      if (!fs.existsSync(process.env.AGY_FINISH_BG)) return;
      clearInterval(poll);
      console.log(JSON.stringify({ type: 'system', subtype: 'task_notification', session_id: 'live-sess-1', task_id: 'bg-frontend-1', tool_use_id: 'tu_fe', status: 'completed' }));
      console.log(JSON.stringify({ type: 'system', subtype: 'background_tasks_changed', session_id: 'live-sess-1', tasks: [] }));
      console.log(JSON.stringify({ type: 'assistant', session_id: 'live-sess-1', message: { content: [{ type: 'text', text: 'Frontend completed cleanly!' }] } }));
      console.log(JSON.stringify({ type: 'result', session_id: 'live-sess-1', result: 'Frontend completed cleanly!', is_error: false }));
    }, 25);
  } else if (turn === 3) {
    console.log(JSON.stringify({ type: 'assistant', session_id: 'live-sess-1', message: { content: [{ type: 'text', text: 'Steer received live!' }] } }));
    console.log(JSON.stringify({ type: 'result', session_id: 'live-sess-1', result: 'Steer received live!', is_error: false }));
  }
});
rl.on('close', () => {
  log({ event: 'stdin_closed', killed, turn });
  process.exit(0);
});
`, { mode: 0o700 });
  const envFile = path.join(home, '.env');
  fs.writeFileSync(envFile, `DEFAULT_AGENT=claude\nCLAUDE_BIN=${fakeClaude}\n`);
  const child = spawn(process.execPath, [botPath], {
    cwd: home,
    env: { HOME: home, TMPDIR: privateTmp(home), PATH: process.env.PATH, AGY_WORKER_MODE: '1', AGY_ADMIN_MODE: '1',
      AGY_ADMIN_ENV_FILE: envFile, AGY_BOT_DATA_DIR: data, OWNER_ID: '123', PROJECTS_DIR: projects,
      DEFAULT_AGENT: 'claude', AGY_LIVE_LOG: logFile, AGY_FINISH_BG: finishBgFlag },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill();
      await exited;
    }
    fs.rmSync(home, { recursive: true, force: true });
  });
  let stderr = '';
  const sentTexts = [];
  const sentPayloads = [];
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.on('message', (message) => {
    if (message?.type !== 'request') return;
    sentPayloads.push(message.payload);
    if (message.payload?.text) sentTexts.push(message.payload.text);
    if (message.payload?.rich_message?.markdown) sentTexts.push(message.payload.rich_message.markdown);
    child.send({ type: 'response', id: message.id, result: { ok: true, result: { message_id: 20 } } });
  });
  const readEvents = () => fs.existsSync(logFile)
    ? fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
    : [];
  const waitFor = (cond, label) => waitUntil(child, cond,
    () => `${label}; stderr=${stderr}; events=${JSON.stringify(readEvents())}; texts=${JSON.stringify(sentTexts)}`);

  // Turn 1: starts background frontend subagent and waits for it.
  child.send({ type: 'update', update: { message: { chat: { id: 123, type: 'private' }, from: { id: 123 }, text: 'build site', message_id: 1 } } });
  await waitFor(() => sentTexts.some((txt) => txt.includes('Waiting for background agents')), 'waiting for background status');

  // Turn 2: normal message while frontend subagent runs -> shows choice buttons (parallel / send live / cancel).
  child.send({ type: 'update', update: { message: { chat: { id: 123, type: 'private' }, from: { id: 123 }, text: '1) presets ok', message_id: 2 } } });
  await waitFor(() => sentPayloads.some((p) => p?.reply_markup?.inline_keyboard?.flat().some((b) => b.text === '💬 Send to this chat')), 'choice prompt with live-send button');
  const choice = sentPayloads.find((p) => p?.reply_markup?.inline_keyboard?.flat().some((b) => b.text === '💬 Send to this chat'));
  const buttons = choice.reply_markup.inline_keyboard.flat();
  assert.ok(buttons.some((b) => b.callback_data.startsWith('par:')), 'parallel button preserved');
  const liveBtn = buttons.find((b) => b.text === '💬 Send to this chat');
  assert.equal(readEvents().filter((e) => e.event === 'stdin').length, 1, 'must NOT auto-inject before user chooses');

  // Clicking "💬 Send to this chat" injects live over stdin without SIGTERM!
  child.send({ type: 'update', update: { callback_query: { id: 'cb-live-1', from: { id: 123 }, data: liveBtn.callback_data, message: { chat: { id: 123, type: 'private' }, message_id: 20 } } } });
  await waitFor(() => readEvents().some((e) => e.event === 'stdin' && e.turn === 2), 'turn 2 delivered via stdin');
  assert.ok(sentTexts.some((txt) => txt.includes('background agents keep working')));

  // Turn 3: explicit /steer while background subagent is still running -> ALSO injected live, NO SIGTERM!
  child.send({ type: 'update', update: { message: { chat: { id: 123, type: 'private' }, from: { id: 123 }, text: '/steer also check footer', message_id: 3 } } });
  await waitFor(() => readEvents().some((e) => e.event === 'stdin' && e.turn === 3), 'turn 3 steer delivered via stdin');

  // Now let the background subagent complete -> worker should close stdin cleanly and deliver final text.
  fs.writeFileSync(finishBgFlag, '1');
  await waitFor(() => readEvents().some((e) => e.event === 'stdin_closed'), 'stdin closed after bg finished');
  await waitFor(() => sentTexts.some((txt) => txt.includes('Frontend completed cleanly!')), 'final frontend reply delivered');

  const events = readEvents();
  assert.equal(events.some((e) => e.event === 'sigterm'), false, 'Background subagent process must NEVER receive SIGTERM');
  assert.equal(events.filter((e) => e.event === 'stdin').length, 3);
});

test('codex.listModels handles large (>1MB) debug models JSON and surfaces gpt-6.3-astra', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-codex-models-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fakeCodex = path.join(dir, 'fake-codex.mjs');
  fs.writeFileSync(fakeCodex, `#!/usr/bin/env node
if (process.argv[2] === 'debug' && process.argv[3] === 'models') {
  const pad = 'x'.repeat(1_200_000);
  process.stdout.write(JSON.stringify({
    models: [
      { slug: 'gpt-6.3-astra', display_name: 'GPT-6.3-Astra', visibility: 'list', base_instructions: pad },
      { slug: 'gpt-reserve', display_name: 'GPT-Reserve', visibility: 'hide' },
      { slug: 'gpt-6.2-sol', display_name: 'GPT-6.2-Sol', visibility: 'list' },
    ],
  }));
}
`, { mode: 0o700 });
  const reg = createAgentRegistry({ CODEX_BIN: fakeCodex, CODEX_CLAUDE_PROXY_URL: 'http://127.0.0.1:15721' });
  const codex = reg.getExact('codex');
  assert.deepEqual(codex.listModels(codex.resolvedBin), [], 'first call must not block: returns cache (empty) and refreshes in background');
  await prewarmModels(reg);
  assert.deepEqual(codex.listModels(codex.resolvedBin), [
    { id: 'gpt-6.3-astra', label: 'GPT-6.3-Astra' },
    { id: 'gpt-6.2-sol', label: 'GPT-6.2-Sol' },
  ]);
});

test('read rules open one folder, keep a symlinked spelling and reach Claude through --settings', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rules-')));
  fs.mkdirSync(path.join(root, 'real'));
  fs.symlinkSync(path.join(root, 'real'), path.join(root, 'link'));
  assert.deepEqual(readAllowRules(path.join(root, 'link')), [`Read(/${root}/link/**)`, `Read(/${root}/real/**)`]);
  assert.deepEqual(readAllowRules('/srv/a [1]/tmp'), ['Read(//srv/a \\[1\\]/tmp/**)']);
  const source = fs.readFileSync(new URL('../src/bot/bot.mjs', import.meta.url), 'utf8');
  assert.match(source, /permissions: \{ allow: readAllowRules\(TMP_DIR\) \}/);
  fs.rmSync(root, { recursive: true, force: true });
});
