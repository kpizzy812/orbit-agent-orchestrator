process.env.ORBIT_LANG = 'en';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { closingQuestion, createInbox, messageLink, previewOf } from '../src/bot/inbox.mjs';

const OWNER = 123, GROUP = -1001234567890, GROUP_LINK = `https://t.me/c/${String(GROUP).slice(4)}`;
const MIN = 60_000, DAY = 86_400_000;
function harness(over = {}) {
  const h = { at: 10 * DAY, state: {}, saves: 0, jobs: [], approvals: [], limits: [], pauses: [], gone: new Set() };
  h.inbox = createInbox({ state: h.state, owner: OWNER, save: () => { h.saves++; }, now: () => h.at, jobs: () => h.jobs, approvals: () => h.approvals,
    limits: () => h.limits, pauses: () => h.pauses, alive: (x) => !h.gone.has(x.threadId), ...over });
  h.add = (n, extra = {}) => h.inbox.record({ jobKey: `k${n}`, convId: `c${n}`, projectKey: 'app', agentId: 'claude', chatId: OWNER, messageId: 100 + n, title: `Task ${n}`, text: `Done ${n}.`, ...extra });
  h.buttons = (p) => p.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
  return h;
}

test('a closing question is found, a question in the middle is not', () => {
  assert.equal(closingQuestion('Tests pass.\n\nShould I push the branch?'), 'Should I push the branch?');
  assert.equal(closingQuestion('Which one?\n1. Redis\n2. Postgres'), 'Which one?');
  assert.equal(closingQuestion('**Merge it now?** \u{1F642}'), 'Merge it now? \u{1F642}');
  assert.equal(closingQuestion('Deploy tonight?\n---\nFiles: a.mjs\nTests: 12 passed'), 'Deploy tonight?', 'the summary above --- counts');
  assert.equal(closingQuestion('Continue?\nMEMORY {"type":"lesson"}\nORBIT_EVIDENCE {"files":["a"]}'), 'Continue?', 'service lines are not the ending');
  assert.equal(closingQuestion('\u3053\u308c\u3067\u3044\u3044\uFF1F'), '\u3053\u308c\u3067\u3044\u3044\uFF1F');
  assert.equal(closingQuestion('Why did it fail? A typo.\nFixed.'), '');
  assert.equal(closingQuestion('Done.\n```\nreally?\n```'), '', 'code is not a question');
  assert.equal(closingQuestion(''), '');
  assert.equal(closingQuestion(undefined), '');
});

test('the preview drops service lines and code and survives emoji at the cut', () => {
  assert.equal(previewOf('## Done\n- fixed **login**\n```js\nx\n```\nCARD {"live":"x"}'), 'Done · fixed login');
  assert.doesNotMatch(previewOf('\u{1F600}'.repeat(20), 10), /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
});

test('rows are sorted by what needs a person', () => {
  const h = harness();
  h.approvals = [{}, {}];
  h.add(1); h.at += 5 * MIN;
  h.add(2, { text: 'Which database?' });
  h.add(3, { kind: 'failed', text: 'exit 1' });
  h.jobs = [{ jobKey: 'k9', convId: 'c9', projectKey: 'app', agentId: 'codex', chatId: OWNER, startedAt: h.at - 3 * MIN, title: 'Running <b>', action: 'npm test', queued: 2 }];
  const p = h.inbox.render(OWNER);
  const at = ['Needs you: 4', 'approval: 2', 'exit 1', 'Which database?', 'Working: 1', 'Running &lt;b&gt;', '2 queued', 'npm test', 'New results: 1', 'Done 1.'].map((x) => p.text.indexOf(x));
  assert.ok(at.every((x) => x >= 0), p.text);
  assert.equal(h.inbox.badge(OWNER), 4);
  assert.deepEqual(h.buttons(p), ['ib:ap', ...[3, 2, 1].map((id) => `ib:o:${id}`), 'ib:clear', 'inbox', 'menu']);
});

test('an empty inbox says so', () => {
  assert.match(harness().inbox.render(OWNER).text, /Nothing needs you/);
});

test('a session keeps one row; an owner message, not another session, closes it', () => {
  const h = harness();
  h.add(1, { text: 'First?' }); h.add(1, { text: 'Second?' }); h.add(2, { text: 'Other?' });
  assert.deepEqual(h.state.inbox.results.map((r) => r.question), ['Second?', 'Other?']);
  assert.equal(h.inbox.handled({ jobKey: 'k1', convId: 'c1' }), 1);
  assert.deepEqual(h.state.inbox.results.map((r) => r.question), ['Other?']);
  h.add(3, { convId: null });
  assert.equal(h.inbox.handled({ jobKey: 'k3', convId: 'new' }), 1, 'without a conversation id the queue decides');
});

test('a session that runs again hides its old row, a deleted topic and an old row disappear', () => {
  const h = harness();
  h.add(1); h.add(2, { chatId: GROUP, threadId: 7 });
  h.jobs = [{ jobKey: 'other', convId: 'c1', projectKey: 'app', agentId: 'claude', chatId: OWNER, startedAt: h.at }];
  assert.deepEqual(h.inbox.view(OWNER).results.map((r) => r.convId), ['c2']);
  h.gone.add(7);
  assert.equal(h.inbox.view(OWNER).results.length, 0);
  h.jobs = [];
  h.at += 4 * DAY;
  assert.equal(h.inbox.view(OWNER).results.length, 0);
});

test('a group never sees sessions of the private chat or of another group', () => {
  const h = harness();
  h.approvals = [{}];
  h.add(1, { title: 'Secret plan', text: 'secret text?' });
  h.add(2, { chatId: GROUP, threadId: 7, title: 'Group task' });
  h.jobs = [{ jobKey: 'p', convId: 'p', projectKey: 'app', agentId: 'claude', chatId: OWNER, startedAt: h.at, title: 'Secret run' }];
  const p = h.inbox.render(GROUP);
  assert.match(p.text, /Group task/);
  assert.doesNotMatch(p.text, /ecret/);
  assert.match(p.text, /In other chats: 1/);
  assert.doesNotMatch(p.text, /Pin this message/);
  assert.ok(!h.buttons(p).includes('ib:ap'));
  assert.match(h.inbox.render(OWNER).text, /Secret plan/);
  assert.equal(h.inbox.clear(GROUP), 1);
  assert.equal(h.state.inbox.results.length, 1, 'clearing a group leaves the rest');
});

test('mark as read keeps questions and failures', () => {
  const h = harness();
  h.add(1); h.add(2, { text: 'Go?' }); h.add(3, { kind: 'failed' });
  assert.equal(h.inbox.clear(OWNER), 1);
  assert.deepEqual(h.state.inbox.results.map((r) => r.kind), ['question', 'failed']);
});

test('links lead to the exact message of a supergroup topic, never to a private chat', () => {
  assert.equal(messageLink({ chatId: GROUP, threadId: 7, messageId: 42 }), `${GROUP_LINK}/7/42`);
  assert.equal(messageLink({ chatId: GROUP, threadId: 0, messageId: 42 }), `${GROUP_LINK}/42`);
  assert.equal(messageLink({ chatId: OWNER, threadId: 0, messageId: 42 }), null);
  const h = harness();
  const there = h.add(1, { chatId: GROUP, threadId: 7, messageId: 42 }), here = h.add(2, { text: 'Go?' });
  assert.equal(h.inbox.card(there, OWNER).reply_markup.inline_keyboard[0][0].url, `${GROUP_LINK}/7/42`);
  assert.match(h.inbox.card(here, OWNER).text, /Reply to this message/);
});

test('a limit pause that needs a button is shown until its session runs again or it gets old', () => {
  const h = harness({ resetText: () => '16:20' });
  h.pauses = [{ jobKey: 'q', convId: 'q', projectKey: 'app', agentId: 'codex', chatId: OWNER, threadId: 0, at: h.at }];
  h.limits = [{ chatId: OWNER }, { chatId: GROUP }];
  assert.match(h.inbox.render(OWNER).text, /Needs you: 1[\s\S]*limit reached[\s\S]*Paused by a limit: 2<\/b> · continue by themselves after 16:20/);
  assert.match(h.inbox.render(GROUP).text, /Nothing needs you[\s\S]*Paused by a limit: 1[\s\S]*In other chats: 1/);
  h.jobs = [{ jobKey: 'q', convId: 'q', projectKey: 'app', agentId: 'codex', chatId: OWNER, startedAt: h.at }];
  assert.equal(h.inbox.badge(OWNER), 0);
  h.jobs = []; h.at += 3 * DAY;
  assert.equal(h.inbox.badge(OWNER), 0);
});

test('a full screen fits one Telegram message', () => {
  const h = harness();
  for (let n = 1; n <= 40; n++) h.add(n, { title: 'T'.repeat(200), text: `${'long '.repeat(200)}${n % 2 ? '?' : ''}` });
  h.jobs = Array.from({ length: 30 }, (_, n) => ({ jobKey: `r${n}`, convId: `r${n}`, projectKey: 'p'.repeat(60), agentId: 'claude', chatId: OWNER, startedAt: h.at, title: 'R'.repeat(200), action: 'a'.repeat(200) }));
  const p = h.inbox.render(OWNER);
  assert.ok(p.text.replace(/<[^>]+>/g, '').length <= 4000);
  assert.match(p.text, /and \d+ more/);
  assert.ok(p.reply_markup.inline_keyboard.flat().every((b) => Buffer.byteLength(b.callback_data) <= 64));
});

test('the live copy is edited only on change, not more often than the gap, and stops when the message is gone', async () => {
  const h = harness();
  const edits = [];
  const edit = async (id, p) => { edits.push([id, p.text]); };
  h.inbox.attach(OWNER, 55, h.inbox.render(OWNER));
  h.add(1);
  assert.equal(await h.inbox.refresh(edit), false, 'too soon');
  h.at += 21_000;
  assert.equal(await h.inbox.refresh(edit), true);
  h.at += 21_000;
  assert.equal(await h.inbox.refresh(edit), false, 'nothing changed');
  assert.equal(edits.length, 1);
  assert.equal(edits[0][0], 55);
  h.jobs = [{ jobKey: 'r', convId: 'r', projectKey: 'app', agentId: 'claude', chatId: OWNER, startedAt: h.at, title: 'Run', action: 'one' }];
  h.at += 21_000; await h.inbox.refresh(edit);
  h.jobs[0].action = 'two'; h.at += 21_000;
  assert.equal(await h.inbox.refresh(edit), false, 'the running action alone is not worth an edit');
  h.add(2); h.at += 21_000;
  await h.inbox.refresh(async () => { throw new Error('Bad Request: message to edit not found'); });
  assert.equal(h.state.inbox.live, null);
  h.inbox.attach(GROUP, 56, {});
  assert.equal(h.state.inbox.live, null, 'a group copy is not self-updating');
  h.inbox.attach(OWNER, 57, {}); h.inbox.detach(OWNER, 58);
  assert.equal(h.state.inbox.live.messageId, 57);
  h.inbox.detach(OWNER, 57);
  assert.equal(h.state.inbox.live, null, 'the message became another screen');
});

test('a temporary Telegram error keeps the live copy and retries later', async () => {
  const h = harness();
  h.inbox.attach(OWNER, 55, {});
  h.at += 21_000;
  assert.equal(await h.inbox.refresh(async () => { throw new Error('Too Many Requests'); }), false);
  assert.equal(h.state.inbox.live.messageId, 55);
  h.at += 21_000;
  assert.equal(await h.inbox.refresh(async () => {}), true);
});

test('damaged stored data does not break the screen', () => {
  for (const inbox of [null, [], 'x', { results: 'x' }, { results: [null, { id: 'a' }], seq: -1, live: { messageId: 'x' } }]) {
    const state = { inbox };
    const box = createInbox({ state, owner: OWNER, now: () => 1 });
    assert.match(box.render(OWNER).text, /Nothing needs you/);
    assert.equal(box.record({ jobKey: 'k', projectKey: 'p', agentId: 'a', chatId: OWNER, text: 'ok' }).id, 1);
  }
});

test('bot: a question lands in /inbox, opening quotes it, the owner\'s reply continues that session and clears the row', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-inbox-'));
  const projects = path.join(home, 'projects'), dir = path.join(home, '.local/share/agy-bot');
  fs.mkdirSync(path.join(projects, 'app'), { recursive: true });
  fs.mkdirSync(dir, { recursive: true });
  const runs = path.join(home, 'runs'), cli = path.join(home, 'claude-cli.mjs');
  fs.writeFileSync(cli, `#!/usr/bin/env node
import fs from 'node:fs';
let stdin = '';
process.stdin.on('data', c => { stdin += c; });
await new Promise(r => { process.stdin.on('end', r); setTimeout(r, 800); });
const all = stdin + process.argv.slice(2).join(' ');
fs.appendFileSync(${JSON.stringify(runs)}, JSON.stringify(process.argv.slice(2)) + '\\n');
console.log(JSON.stringify({ type: 'result', is_error: false, session_id: 'conv-1', result: all.includes('second message') ? 'All finished.' : 'Tests pass. Should I push it?' }));
`, { mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ currentProject: 'app', currentAgent: 'claude', onboarding: { step: 'done' } }));
  const child = spawn(process.execPath, [path.resolve('src/bot/bot.mjs')], { cwd: home, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    env: { HOME: home, PATH: process.env.PATH, OWNER_ID: String(OWNER), PROJECTS_DIR: projects, CLAUDE_BIN: cli, DEFAULT_AGENT: 'claude', AGY_WORKER_MODE: '1', ORBIT_LANG: 'en', TMPDIR: os.tmpdir() } });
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
  const text = (value, message_id, extra = {}) => child.send({ type: 'update', update: { message: { chat: { id: OWNER, type: 'private' }, from: { id: OWNER }, text: value, message_id, ...extra } } });
  const tap = (data, message_id) => child.send({ type: 'update', update: { callback_query: { id: `cb-${data}`, from: { id: OWNER }, data, message: { message_id, chat: { id: OWNER, type: 'private' } } } } });
  const stored = () => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')).inbox?.results || []; } catch { return []; } };

  text('first message', 1);
  await waitFor(() => stored().some((r) => r.kind === 'question'), 'question stored');
  const row = stored()[0];
  text('/inbox', 2);
  const screen = await waitFor(() => calls.find((c) => c.method === 'sendMessage' && /Inbox/.test(c.text || '')), 'inbox screen');
  assert.match(screen.text, /Needs you: 1/);
  assert.match(screen.text, /Should I push it\?/);

  tap(`ib:o:${row.id}`, screen.id);
  const card = await waitFor(() => calls.find((c) => /Reply to this message to continue/.test(c.text || '')), 'opened row');
  assert.equal(card.reply_parameters.message_id, row.messageId, 'quotes the original answer');
  assert.equal(stored().length, 1, 'a question stays until it is answered');

  text('second message', 3, { reply_to_message: { message_id: card.id, from: { id: 1, is_bot: true }, text: 'x' } });
  await waitFor(() => fs.readFileSync(runs, 'utf8').trim().split('\n').length === 2, 'second run');
  assert.match(fs.readFileSync(runs, 'utf8').trim().split('\n')[1], /conv-1/, 'the same conversation is resumed');
  const after = await waitFor(() => stored().find((r) => r.kind === 'result'), 'result stored');
  assert.equal(stored().length, 1);
  assert.match(after.preview, /All finished/);

  tap('ib:clear', screen.id);
  await waitFor(() => stored().length === 0, 'cleared');
  const edit = await waitFor(() => calls.filter((c) => c.method === 'editMessageText' && c.message_id === screen.id).at(-1), 'screen edited');
  assert.match(edit.text, /Nothing needs you/);
});
