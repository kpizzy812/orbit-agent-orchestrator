process.env.ORBIT_LANG = 'en';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createPromptDesk, describeInput } from '../src/bot/prompt-card.mjs';

const OWNER = 123, GROUP = -1001234567890;
const botPath = fileURLToPath(new URL('../src/bot/bot.mjs', import.meta.url));
const plain = (html) => html.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');

// A stand-in for Telegram that keeps the messages and enforces the limits that matter here.
function fakeTelegram() {
  const messages = new Map(), calls = [];
  let seq = 100;
  const check = (m) => {
    if (plain(m.text).length > 4096) throw new Error('Bad Request: message is too long');
    for (const tag of ['b', 'i', 'pre', 'code']) assert.equal(m.text.split(`<${tag}>`).length, m.text.split(`</${tag}>`).length, `unbalanced <${tag}>`);
    for (const b of m.reply_markup?.inline_keyboard?.flat() || []) assert.ok(b.text && Buffer.byteLength(b.callback_data) <= 64);
  };
  const tgApi = { messages, calls, fail: false,
    async tg(method, body) {
      calls.push({ method, ...body });
      const m = messages.get(body.message_id);
      if (!m) throw new Error('Bad Request: message to edit not found');
      const next = { ...m, ...body };
      check(next);
      messages.set(body.message_id, next);
      return next;
    },
    async send(chatId, threadId, text, extra) {
      if (tgApi.fail) throw new Error('Forbidden: bot was blocked by the user');
      const m = { chat_id: chatId, threadId, text, ...extra, message_id: ++seq };
      check(m);
      messages.set(m.message_id, m);
      return m;
    },
    last: () => [...messages.values()].at(-1),
    buttons: (m) => m.reply_markup.inline_keyboard.flat(),
    press: (m, label, from = OWNER, chat = m.chat_id) => {
      const b = tgApi.buttons(m).find((x) => x.text.includes(label));
      assert.ok(b, `no button "${label}" in ${JSON.stringify(m.reply_markup)}`);
      return { id: 'cb', from: { id: from }, data: b.callback_data, message: { message_id: m.message_id, chat: { id: chat } } };
    } };
  return tgApi;
}
const QUESTION = { questions: [{ question: 'Which <database>?', header: 'Database', multiSelect: false, options: [{ label: 'Redis', description: 'In memory & fast' }, { label: 'Postgres', description: 'SQL' }] }] };
const MULTI = { questions: [{ question: 'Which languages?', multiSelect: true, options: [{ label: 'Go' }, { label: 'Rust' }, { label: 'JS' }] }] };
const RULE = { type: 'addRules', behavior: 'allow', destination: 'localSettings', rules: [{ toolName: 'Bash', ruleContent: 'npm test' }] };
let requests = 0;
const ask = (tool, input, over = {}) => JSON.stringify({ type: 'control_request', request_id: `r${++requests}`, request: { subtype: 'can_use_tool', tool_name: tool, input, ...over } });

function harness(over = {}, ctx = {}) {
  const h = { tg: fakeTelegram(), sent: [], cards: [], open: [] };
  h.desk = createPromptDesk({ owner: OWNER, tg: h.tg.tg, send: h.tg.send, ...over });
  h.run = h.desk.session({ chatId: OWNER, threadId: 0, replyTo: 7, label: 'app', title: 'Fix <login>', jobKey: 'k1', convId: 'c1', projectKey: 'app',
    write: (o) => h.sent.push(o.response), onCard: (id) => h.cards.push(id), onChange: (n) => h.open.push(n), ...ctx });
  h.ask = async (...args) => { h.run.feed(ask(...args)); await delay(5); return h.tg.last(); };
  h.now = (m) => h.tg.messages.get(m.message_id);
  h.reply = (m, text, over2 = {}) => h.desk.reply({ from: { id: OWNER }, chat: { id: m.chat_id }, text, reply_to_message: { message_id: m.message_id }, ...over2 });
  return h;
}

test('a question becomes one button per option; the tap answers and closes the card', async () => {
  const h = harness();
  const m = await h.ask('AskUserQuestion', QUESTION);
  assert.deepEqual(h.tg.buttons(m).map((b) => b.text), ['1. Redis', '2. Postgres']);
  assert.match(m.text, /Fix &lt;login&gt;/);
  assert.match(m.text, /Which &lt;database&gt;\?/);
  assert.match(plain(m.text), /1\. Redis — In memory & fast/);
  assert.equal(m.reply_parameters.message_id, 7);
  assert.equal(await h.desk.tap(h.tg.press(m, 'Postgres')), 'Sent to the agent');
  await delay(5);
  assert.deepEqual(h.sent[0].response.updatedInput.answers, { 'Which <database>?': 'Postgres' });
  assert.match(plain(h.now(m).text), /Your answer: Postgres/);
  assert.equal(h.tg.buttons(h.now(m)).length, 0);
  assert.deepEqual([h.cards, h.open], [[m.message_id], [1, 0]]);
});

test('several options are ticked first and sent with one button', async () => {
  const h = harness();
  const m = await h.ask('AskUserQuestion', MULTI);
  assert.equal(await h.desk.tap(h.tg.press(m, 'Send the choice')), 'Choose at least one option.');
  for (const label of ['Go', 'Rust', 'JS', 'Rust']) await h.desk.tap(h.tg.press(h.now(m), label));
  assert.deepEqual(h.tg.buttons(h.now(m)).map((b) => b.text), ['☑️ 1. Go', '▫️ 2. Rust', '☑️ 3. JS', '✓ Send the choice (2)']);
  assert.equal(h.sent.length, 0);
  await h.desk.tap(h.tg.press(h.now(m), 'Send the choice'));
  assert.equal(h.sent[0].response.updatedInput.answers['Which languages?'], 'Go, JS');
});

test('a permission card shows the exact command and what "until the task ends" covers', async () => {
  const h = harness();
  const m = await h.ask('Bash', { command: 'npm test && echo "<ok>"', description: 'Run the tests', run_in_background: true }, { permission_suggestions: [RULE], decision_reason: 'Requires approval' });
  assert.match(plain(m.text), /npm test && echo "<ok>"\nrun_in_background: true/);
  assert.match(plain(m.text), /Agent's note: Run the tests/);
  assert.match(plain(m.text), /covers: Bash\(npm test\)/);
  assert.deepEqual(h.tg.buttons(m).map((b) => b.text), ['✅ Allow once', '⛔ Deny', '✅ Until the task ends']);
  await h.desk.tap(h.tg.press(m, 'Until the task ends'));
  assert.equal(h.sent[0].response.updatedPermissions[0].destination, 'session');
  const n = await h.ask('WebFetch', { url: 'https://example.com/a' });
  assert.match(plain(n.text), /asks to use: WebFetch\nurl: https:\/\/example\.com\/a/);
  assert.deepEqual(h.tg.buttons(n).map((b) => b.text), ['✅ Allow once', '⛔ Deny'], 'no rule suggested, no such button');
  await h.desk.tap(h.tg.press(n, 'Deny'));
  assert.equal(h.sent[1].response.behavior, 'deny');
  assert.match(plain(h.now(n).text), /Not allowed/);
});

test('hidden characters and a cut part are visible; a rule for a cut request is not offered', async () => {
  assert.match(describeInput('Bash', { command: 'echo a\u202Eb\u200B\r' }).text, /^echo a\\u\{202e\}b\\u\{200b\}\\u\{d\}$/);
  const h = harness();
  const m = await h.ask('Bash', { command: `echo ${'<&'.repeat(4000)}; rm -rf build` }, { permission_suggestions: [RULE] });
  assert.match(plain(m.text), /characters are not shown/);
  assert.match(plain(m.text), /a part of it is not shown/);
  assert.match(plain(m.text), /rm -rf build/, 'the end of the command is always there');
  assert.equal(h.tg.buttons(m).length, 2);
  await h.desk.tap({ ...h.tg.press(m, 'Deny'), data: h.tg.press(m, 'Deny').data.replace(/d$/, 's') });
  assert.equal(h.sent.length, 0, 'a forged action is ignored');
});

test('the longest question still fits into one message', async () => {
  const h = harness();
  const options = Array.from({ length: 20 }, (_, i) => ({ label: `${i} ${'label '.repeat(40)}`, description: 'description '.repeat(60) }));
  const m = await h.ask('AskUserQuestion', { questions: [{ question: '\u{1F600}?'.repeat(2000), header: 'h'.repeat(200), options }] });
  assert.equal(h.tg.buttons(m).length, 20);
  assert.ok(m.message_id);
});

test('only the owner, in the same chat, on the same message, once', async () => {
  const h = harness({}, { chatId: GROUP, threadId: 5 });
  const m = await h.ask('Bash', { command: 'ls' });
  assert.equal(await h.desk.tap(h.tg.press(m, 'Allow', 999)), '');
  assert.match(await h.desk.tap(h.tg.press(m, 'Allow', OWNER, OWNER)), /Already closed/);
  const other = h.tg.press(m, 'Allow'); other.message.message_id = 1;
  assert.match(await h.desk.tap(other), /Already closed/);
  assert.equal(await h.reply(m, 'no', { from: { id: 999 } }), false);
  assert.equal(await h.reply(m, 'no', { chat: { id: OWNER } }), false);
  assert.equal(h.sent.length, 0);
  assert.equal(h.tg.buttons(h.now(m)).length, 2, 'a foreign tap does not close the card');
  const allow = h.tg.press(m, 'Allow');
  assert.equal(await h.desk.tap(allow), 'Sent to the agent');
  assert.match(await h.desk.tap(allow), /Already closed/);
  assert.equal(h.sent.length, 1);
});

test('a reply is the owner\'s own answer, or a refusal with a reason', async () => {
  const h = harness();
  const q = await h.ask('AskUserQuestion', QUESTION);
  assert.equal(await h.reply(q, '/stop'), false, 'commands stay commands');
  assert.equal(await h.reply(q, undefined), false, 'a photo or a voice message goes the usual way');
  assert.equal(await h.reply(q, 'SQLite'), true);
  assert.deepEqual(h.sent[0].response.updatedInput.answers, { 'Which <database>?': 'SQLite' });
  const p = await h.ask('Bash', { command: 'npm publish' });
  assert.equal(await h.reply(p, 'yes'), true);
  assert.equal(h.sent[1].response.behavior, 'deny', 'words never allow, only the button does');
  assert.match(h.sent[1].response.message, /yes/);
  assert.equal(await h.reply(p, 'again'), false, 'a closed card is an ordinary message');
});

test('timeout, withdrawal and the end of the run close the card and allow nothing', async () => {
  const h = harness({ timeoutMs: 40 });
  const m = await h.ask('Bash', { command: 'ls' });
  const late = h.tg.press(m, 'Allow');
  await delay(100);
  assert.match(h.now(m).text, /No answer in time: not allowed/);
  assert.equal(h.sent[0].response.behavior, 'deny');
  assert.match(await h.desk.tap(late), /Already closed/);
  assert.equal(h.sent.length, 1);
  const g = harness();
  const a = await g.ask('AskUserQuestion', QUESTION);
  g.run.feed(JSON.stringify({ type: 'control_cancel_request', request_id: `r${requests}` }));
  const b = await g.ask('Bash', { command: 'ls' });
  g.run.close();
  await delay(5);
  assert.match(g.now(a).text, /no longer needs/);
  assert.match(g.now(b).text, /nothing was allowed/);
  assert.equal(g.sent.length, 0);
});

test('a card from before a restart answers nothing and loses its buttons', async () => {
  const h = harness();
  const m = await h.ask('Bash', { command: 'ls' });
  const fresh = createPromptDesk({ owner: OWNER, tg: h.tg.tg, send: h.tg.send });
  assert.match(await fresh.tap(h.tg.press(m, 'Allow')), /Already closed/);
  assert.equal(h.tg.buttons(h.now(m)).length, 0);
  assert.equal(await fresh.tap({ from: { id: OWNER }, data: 'pr:zz:a' }), '');
  assert.equal(h.sent.length, 0);
});

test('an undelivered card is a refusal; a run that ends during the delivery leaves no live buttons', async () => {
  const h = harness();
  h.tg.fail = true;
  await h.ask('Bash', { command: 'ls' });
  assert.equal(h.sent[0].response.behavior, 'deny');
  assert.equal(h.desk.list().length, 0);
  const slow = fakeTelegram();
  const desk = createPromptDesk({ owner: OWNER, tg: slow.tg, send: async (...a) => { await delay(30); return slow.send(...a); } });
  const run = desk.session({ chatId: OWNER, threadId: 0, write() {} });
  run.feed(ask('Bash', { command: 'ls' }));
  await delay(5);
  run.close();
  await delay(60);
  assert.equal(slow.buttons(slow.last()).length, 0);
});

test('open prompts are listed for the inbox without internals', async () => {
  const h = harness();
  const m = await h.ask('AskUserQuestion', QUESTION);
  await h.ask('Bash', { command: 'npm test' });
  const list = h.desk.list();
  assert.deepEqual(list.map((x) => [x.kind, x.text]), [['question', 'Which <database>?'], ['permission', 'Bash: npm test']]);
  assert.equal(list[0].messageId, m.message_id);
  assert.equal(list[0].jobKey, 'k1');
  assert.equal(JSON.stringify(list), JSON.stringify(list.map(({ write, onCard, ...x }) => x)));
  h.run.close();
  assert.equal(h.desk.list().length, 0);
});

// A CLI that speaks the recorded protocol: asks a question and then a permission, and prints what it was told.
const FAKE_CLI = `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const input = readline.createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const read = async () => { const { value, done } = await input.next(); return done ? null : JSON.parse(value); };
const call = async (request_id, tool_name, toolInput, extra) => {
  out({ type: 'control_request', request_id, request: { subtype: 'can_use_tool', tool_name, input: toolInput, ...extra } });
  for (let m; (m = await read());) if (m.type === 'control_response' && m.response.request_id === request_id) return m.response.response;
  process.exit(3);
};
if (process.env.RUNS_FILE) fs.appendFileSync(process.env.RUNS_FILE, JSON.stringify(process.argv.slice(2)) + '\\n');
await read();
out({ type: 'system', subtype: 'init', session_id: 'conv-1' });
const q = await call('q1', 'AskUserQuestion', ${JSON.stringify(QUESTION)}, { requires_user_interaction: true });
const db = Object.values(q.updatedInput?.answers || { x: 'none' })[0];
const p = await call('p1', 'Bash', { command: 'migrate ' + db }, {});
out({ type: 'result', is_error: false, session_id: 'conv-1', result: 'Database ' + db + ', migration ' + p.behavior + '.' });
process.exit(0);
`;
function writeCli(dir) {
  const cli = path.join(dir, 'claude-cli.mjs');
  fs.writeFileSync(cli, FAKE_CLI, { mode: 0o700 });
  return cli;
}

test('end to end: a running CLI process asks, the taps in Telegram answer it, the same process goes on', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-prompt-'));
  const child = spawn(process.execPath, [writeCli(dir)], { stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => { child.kill(); fs.rmSync(dir, { recursive: true, force: true }); });
  const tg = fakeTelegram(), desk = createPromptDesk({ owner: OWNER, tg: tg.tg, send: tg.send }), rest = [];
  const run = desk.session({ chatId: GROUP, threadId: 9, label: 'app', write: (o) => child.stdin.write(`${JSON.stringify(o)}\n`) });
  let buffer = '';
  child.stdout.on('data', (c) => { buffer += c; for (let i; (i = buffer.indexOf('\n')) >= 0; buffer = buffer.slice(i + 1)) if (!run.feed(buffer.slice(0, i))) rest.push(JSON.parse(buffer.slice(0, i))); });
  const closed = new Promise((resolve) => child.once('close', (code) => { run.close(); resolve(code); }));
  const card = async (n) => { for (let i = 0; i < 200 && tg.messages.size < n; i++) await delay(25); return tg.last(); };
  child.stdin.write('{"type":"user","message":{"role":"user","content":"go"}}\n');
  const q = await card(1);
  assert.equal(q.threadId, 9);
  assert.equal(await desk.tap(tg.press(q, 'Postgres')), 'Sent to the agent');
  const p = await card(2);
  assert.match(p.text, /migrate Postgres/);
  assert.equal(await desk.tap(tg.press(p, 'Allow once')), 'Sent to the agent');
  assert.equal(await closed, 0);
  assert.equal(rest.at(-1).result, 'Database Postgres, migration allow.');
  assert.ok([...tg.messages.values()].every((m) => !tg.buttons(m).length));
});

// The same through the real bot process. It starts to run by itself once bot.mjs uses the module (see the wiring list there).
const wired = fs.readFileSync(botPath, 'utf8').includes('prompt-card.mjs');
test('bot: the question and the permission arrive as buttons and the taps finish the same run', { skip: wired ? false : 'bot.mjs is not wired to prompt-card.mjs yet' }, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-prompt-bot-'));
  const projects = path.join(home, 'projects'), dir = path.join(home, '.local/share/agy-bot'), runs = path.join(home, 'runs');
  fs.mkdirSync(path.join(projects, 'app'), { recursive: true });
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ currentProject: 'app', currentAgent: 'claude', onboarding: { step: 'done' } }));
  const child = spawn(process.execPath, [botPath], { cwd: home, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    env: { HOME: home, PATH: process.env.PATH, OWNER_ID: String(OWNER), PROJECTS_DIR: projects, CLAUDE_BIN: writeCli(home), DEFAULT_AGENT: 'claude', AGY_WORKER_MODE: '1',
      ORBIT_LANG: 'en', TMPDIR: home, RUNS_FILE: runs } });
  t.after(async () => {
    if (child.exitCode === null) await new Promise((resolve) => { child.once('exit', resolve); child.kill(); });
    fs.rmSync(home, { recursive: true, force: true });
  });
  let errors = '';
  const calls = [];
  child.stderr.on('data', (c) => { errors += c; });
  child.on('message', (m) => {
    if (m.type !== 'request') return;
    calls.push({ id: m.id, method: m.method, ...m.payload });
    child.send({ type: 'response', id: m.id, result: { ok: true, result: { message_id: m.id } } });
  });
  const waitFor = async (fn, what) => {
    for (const end = Date.now() + 15000; Date.now() < end; await delay(40)) { const hit = fn(); if (hit) return hit; }
    throw new Error(`Timed out: ${what}\n${errors}\n${JSON.stringify(calls.map((c) => [c.method, c.text]))}`);
  };
  const say = (text, message_id, extra = {}) => child.send({ type: 'update', update: { message: { chat: { id: OWNER, type: 'private' }, from: { id: OWNER }, text, message_id, ...extra } } });
  const tap = (card, label) => child.send({ type: 'update', update: { callback_query: { id: `cb-${label}`, from: { id: OWNER },
    data: card.reply_markup.inline_keyboard.flat().find((b) => b.text.includes(label)).callback_data, message: { message_id: card.id, chat: { id: OWNER, type: 'private' } } } } });
  const card = (re) => waitFor(() => calls.find((c) => c.method === 'sendMessage' && re.test(c.text || '') && c.reply_markup), String(re));

  say('go', 1);
  const question = await card(/Which &lt;database&gt;\?/);
  say('/inbox', 2);
  const inbox = await card(/Inbox/);
  assert.match(inbox.text, /Needs you: 1/);
  assert.match(inbox.text, /Which &lt;database&gt;\?/);
  tap(question, 'Postgres');
  const permission = await card(/migrate Postgres/);
  say('not on production', 3, { reply_to_message: { message_id: permission.id, from: { id: 1, is_bot: true }, text: 'x' } });
  await waitFor(() => calls.find((c) => /Database Postgres, migration deny\./.test(JSON.stringify(c))), 'final answer');
  await waitFor(() => calls.find((c) => c.method === 'editMessageText' && c.message_id === permission.id && /not on production/.test(c.text)), 'card closed');
  const launched = fs.readFileSync(runs, 'utf8').trim().split('\n');
  assert.equal(launched.length, 1, 'one process from the question to the result');
  assert.match(launched[0], /"--permission-prompt-tool","stdio"/);
});
