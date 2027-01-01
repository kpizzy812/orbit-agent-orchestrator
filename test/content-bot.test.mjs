// The content topic in the real bot process: the orchestrator's tool, the owner's button, a quiet event that stays out of the chat.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const OWNER = 123, FORUM = -987;

test('the tool fills the topic, the button is kept on disk, the event turn writes nothing to the chat', { skip: process.getuid?.() !== 0 && 'admin mode needs root', timeout: 90_000 }, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-'));
  const projects = path.join(home, 'projects'), data = path.join(home, 'data'), log = path.join(home, 'log.jsonl'), cli = path.join(home, 'cli.mjs');
  for (const dir of [data, path.join(projects, 'app')]) fs.mkdirSync(dir, { recursive: true });
  const video = path.join(projects, 'app', 'reel.mp4');
  fs.writeFileSync(video, 'small clip');
  fs.writeFileSync(path.join(home, 'admin.env'), '');
  fs.writeFileSync(cli, `#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
let prompt = process.argv.join(' ');
process.stdin.on('data', d => { prompt += d; });
await new Promise(r => { process.stdin.on('end', r); setTimeout(r, 700); });
const call = body => JSON.parse(spawnSync(process.execPath, [${JSON.stringify(path.resolve('scripts/orchestra-call.mjs'))}], { input: JSON.stringify(body), encoding: 'utf8' }).stdout || '{}');
if (prompt.includes('a quiet event')) {
  const reel = { action: 'content', op: 'add', title: 'Reel', project: 'app', video_ru: ${JSON.stringify(video)}, description_ru: 'words' };
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ event: prompt.includes('published: Insta EN'), add: call(reel), again: call(reel), list: call({ action: 'content', op: 'list' }) }) + '\\n');
}
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'lead' }));
console.log(JSON.stringify({ type: 'assistant', session_id: 'lead', message: { content: [{ type: 'text', text: 'LOUD ANSWER' }] } }));
console.log(JSON.stringify({ type: 'result', is_error: false, result: 'LOUD ANSWER', session_id: 'lead' }));
`, { mode: 0o700 });
  fs.writeFileSync(path.join(data, 'state.json'), JSON.stringify({ currentProject: 'app', currentAgent: 'claude', onboarding: { step: 'done' }, contexts: { [`${FORUM}:7`]: { key: `${FORUM}:7`, chatId: FORUM, threadId: 7, projectKey: '_root', agentId: 'claude', title: 'Orchestrator' } },
    orchestra: { generation: 'g1', mandate: 'g1', enabled: true, chatId: FORUM, threadId: 7, agent: 'claude', convId: null, peers: 'off', events: [], audit: [], approvals: [], meetings: [], spend: [], delivered: [] } }));
  // A mark made long ago whose event was not delivered before the restart.
  fs.writeFileSync(path.join(data, 'content.json'), JSON.stringify({ events: [{ id: 'e1', pack: 'p0', title: 'Old reel', project: 'app', kind: 'out', platform: 'x', label: 'Insta EN', at: Date.now() - 600_000 }] }));
  const child = spawn(process.execPath, [path.resolve('src/bot/bot.mjs')], { cwd: home, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    env: { HOME: home, PATH: process.env.PATH, OWNER_ID: String(OWNER), PROJECTS_DIR: projects, CLAUDE_BIN: cli, DEFAULT_AGENT: 'claude', ORBIT_LANG: 'en',
      AGY_WORKER_MODE: '1', AGY_ADMIN_MODE: '1', AGY_BOT_DATA_DIR: data, AGY_ADMIN_ENV_FILE: path.join(home, 'admin.env'), ORBIT_CLI_UPDATE: 'off', ORBIT_UPDATE_CHECK: 'off' } });
  t.after(async () => {
    if (child.exitCode === null) await new Promise(resolve => { child.once('exit', resolve); child.kill(); });
    fs.rmSync(home, { recursive: true, force: true });
  });
  const calls = []; let errors = '', next = 1000;
  child.stderr.on('data', c => { errors += c; });
  child.on('message', m => {
    if (m.type !== 'request') return;
    const id = ++next;
    calls.push({ method: m.method, body: m.payload, id });
    child.send({ type: 'response', id: m.id, result: { ok: true, result: { message_id: id, message_thread_id: id } } });
  });
  const until = async (what, fn) => {
    for (const end = Date.now() + 20_000; Date.now() < end; await delay(50)) { const hit = fn(); if (hit) return hit; }
    assert.fail(`${what}\n${errors.slice(-3000)}\n${calls.map(c => `${c.method} ${JSON.stringify(c.body).slice(0, 200)}`).join('\n')}`);
  };
  const saved = () => JSON.parse(fs.readFileSync(path.join(data, 'content.json'), 'utf8'));
  const card = await until('the card', () => calls.find(c => c.method === 'sendMessage' && JSON.stringify(c.body.reply_markup || '').includes('ct:')));
  const row = await until('the turn', () => fs.existsSync(log) && JSON.parse(fs.readFileSync(log, 'utf8').split('\n')[0]));
  assert.equal(row.event, true);
  assert.equal(row.add.result?.queued, true, JSON.stringify(row));
  assert.equal(row.again.result?.duplicate, true, JSON.stringify(row));
  assert.equal(row.list.result?.packs.length, 1);
  const topic = calls.find(c => c.method === 'createForumTopic');
  assert.equal(topic.body.chat_id, FORUM);
  const sent = calls.filter(c => /^send(?:Video|Document|Message)$/.test(c.method) && c.body.message_thread_id === topic.id);
  assert.deepEqual(sent.map(c => c.method), ['sendMessage', 'sendVideo', 'sendMessage', 'sendDocument', 'sendMessage']);
  assert.ok(sent.every(c => c.body.disable_notification === true));
  for (const i of [1, 3]) assert.equal(Buffer.from(sent[i].body.bytes, 'base64').toString(), 'small clip');
  assert.equal(sent[3].body.disable_content_type_detection, true, 'the file stays a file');
  assert.equal(sent[1].body.disable_content_type_detection, undefined);

  const press = from => child.send({ type: 'update', update: { callback_query: { id: `q${from}`, from: { id: from }, data: card.body.reply_markup.inline_keyboard[0][0].callback_data,
    message: { message_id: card.id, message_thread_id: topic.id, chat: { id: FORUM, type: 'supergroup', is_forum: true } } } } });
  press(999);
  await delay(500);
  assert.deepEqual(saved().packs[0].marks, {});
  press(OWNER);
  await until('the mark on disk', () => Object.keys(saved().packs[0].marks).length === 1);
  await until('the redrawn card', () => calls.some(c => c.method === 'editMessageText' && c.body.message_id === card.id && /✅ Insta RU \d\d:\d\d/.test(JSON.stringify(c.body.reply_markup))));

  await until('the end of the turn', () => !Object.values(JSON.parse(fs.readFileSync(path.join(data, 'state.json'), 'utf8')).jobs || {}).some(j => j.active));
  await delay(2500); // a delayed live reply would have gone out by now
  const chat = calls.filter(c => /^(?:send|editMessageText)/.test(c.method) && c.method !== 'sendChatAction' && c.body.message_thread_id !== topic.id && ![card.id, sent[0].id].includes(c.body.message_id));
  assert.deepEqual(chat.filter(c => !/Bot restart|restarted|started/i.test(JSON.stringify(c.body))).map(c => JSON.stringify(c.body)), []);
  assert.ok(!calls.some(c => JSON.stringify(c.body).includes('LOUD ANSWER')));
  assert.equal(saved().events.some(e => e.id === 'e1'), false);
});
