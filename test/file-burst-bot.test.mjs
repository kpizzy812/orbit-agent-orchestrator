// Several files sent in one go are one request, with the real bot: forwards without the author's name carry neither a
// forward mark nor an album id, so only their arrival together joins them.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

const OWNER = 123, DM = { id: OWNER, type: 'private' }, GROUP = { id: -100777, type: 'supergroup', is_forum: true };
const ROOT = { skip: process.getuid?.() !== 0 && 'an admin worker runs as root only' };
const photo = { photo: [{ file_id: 'shot-small' }, { file_id: 'shot' }] };
const doc = (name) => ({ document: { file_id: name, file_name: name } });
const video = (name, size = 10) => ({ video: { file_id: name, file_name: name, file_size: size } });
const marked = (name) => ({ forward_origin: { type: 'hidden_user', sender_user_name: name }, forward_date: 1 });

// Root runs an admin worker (topics of a group); without `admin` it is a guest: a client with a private chat only.
async function start(t, { admin = false, leader = false } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'burst-'));
  const data = admin ? path.join(home, 'data') : path.join(home, '.local/share/agy-bot');
  const projects = path.join(home, 'projects'), runs = path.join(home, 'runs'), gate = path.join(home, 'busy'), envFile = path.join(home, '.env');
  fs.mkdirSync(data, { recursive: true });
  fs.mkdirSync(path.join(projects, 'app'), { recursive: true });
  fs.writeFileSync(path.join(data, 'state.json'), JSON.stringify({ onboarding: { step: 'done' }, currentProject: 'app', currentAgent: 'agy', setupSeen: true,
    ...(leader ? { contexts: { [`${GROUP.id}:77`]: { chatId: GROUP.id, threadId: 77, projectKey: '_root', agentId: 'agy', title: 'Orchestrator' } } } : {}),
    orchestra: leader ? { enabled: true, chatId: GROUP.id, threadId: 77, project: '_root', agent: 'agy', generation: 1, meetings: [], timers: [] } : { enabled: false, autoOff: true } }));
  const cli = path.join(home, 'agy.mjs');
  fs.writeFileSync(cli, `#!${process.execPath}
import fs from 'node:fs';
const argv = process.argv.slice(2);
if (argv[0] === 'models' || !argv.includes('-p')) process.exit(0);
fs.appendFileSync(${JSON.stringify(runs)}, JSON.stringify({ at: Date.now(), leader: process.env.ORBIT_LEADER === '1', prompt: argv[argv.indexOf('-p') + 1] }) + '\\n');
while (fs.existsSync(${JSON.stringify(gate)})) await new Promise(r => setTimeout(r, 30));
console.log(JSON.stringify({ event: 'result', result: { response: 'accepted', status: 'SUCCESS' } }));
`, { mode: 0o700 });
  fs.writeFileSync(envFile, `DEFAULT_AGENT=agy\nAGY_BIN=${cli}\n`);
  const child = spawn(process.execPath, [path.resolve('src/bot/bot.mjs')], {
    cwd: home, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    env: { HOME: home, PATH: '/usr/bin:/bin', OWNER_ID: String(OWNER), AGY_WORKER_MODE: '1', PROJECTS_DIR: projects, DEFAULT_AGENT: 'agy', AGY_BIN: cli,
      CLAUDE_BIN: '/nonexistent', CODEX_BIN: '/nonexistent', GEMINI_BIN: '/nonexistent', ORBIT_LANG: 'en',
      ...(admin ? { AGY_ADMIN_MODE: '1', AGY_ADMIN_ENV_FILE: envFile, AGY_BOT_DATA_DIR: data } : {}) },
  });
  const exited = new Promise((r) => child.once('exit', r));
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await exited; }
    fs.rmSync(home, { recursive: true, force: true });
  });
  let errors = '', id = 0;
  child.stderr.on('data', (d) => { errors += d; });
  const sent = [];
  child.on('message', (request) => {
    if (request.type !== 'request') return;
    sent.push(request);
    const reply = (body) => child.send({ type: 'response', id: request.id, ...body });
    if (request.method === 'getFile' && /broken/.test(request.payload.file_id)) return reply({ error: 'file is too big' });
    if (request.method === 'downloadFile') return reply({ result: Buffer.from(`bytes of ${request.payload.file_path}`).toString('base64') });
    reply({ result: { ok: true, result: request.method === 'getFile' ? { file_path: `files/${request.payload.file_id}` } : { message_id: 5000 + sent.length } } });
  });
  const lines = () => (fs.existsSync(runs) ? fs.readFileSync(runs, 'utf8').trim().split('\n').map(JSON.parse) : []);
  const state = () => JSON.parse(fs.readFileSync(path.join(data, 'state.json'), 'utf8'));
  const bot = {
    child, exited, sent, state, gate,
    say: (extra, place = {}) => child.send({ type: 'update', update: { message: { message_id: ++id, date: Math.floor(Date.now() / 1000), chat: DM, from: { id: OWNER }, ...place, ...extra } } }),
    prompts: () => lines().map((r) => r.prompt), runs: lines,
    queued: () => Object.values(state().jobs || {}).flatMap((j) => j.queued || []),
    texts: () => sent.map((r) => r.payload?.text || ''),
    async until(label, probe) {
      for (const end = Date.now() + 30_000; Date.now() < end; await delay(40)) { let hit; try { hit = probe(); } catch {} if (hit) return hit; }
      throw Error(`Timeout: ${label}\n${errors.slice(-1500)}\n${JSON.stringify({ runs: lines(), texts: bot.texts() }).slice(-3000)}`);
    },
    async only(n) { // exactly n requests, also after everything still waiting had its time
      await bot.until(`${n} request(s)`, () => lines().length >= n);
      await delay(1600);
      assert.equal(lines().length, n, JSON.stringify(bot.prompts()));
      return bot.prompts();
    },
  };
  return bot;
}
const topic = { chat: GROUP, message_thread_id: 77, is_topic_message: true, reply_to_message: { message_id: 77, from: { id: 1 } } };

test('a photo and a document without a forward mark are one request in a topic', ROOT, async (t) => {
  const bot = await start(t, { admin: true });
  bot.say(photo, topic);
  bot.say(doc('bills.csv'), topic);
  const [prompt] = await bot.only(1);
  assert.match(prompt, /2 attachments together. This is ONE request/);
  assert.match(prompt, /\[1\] \[photo: \S+\]\n\n\[2\] \[file bills\.csv: \S+bills\.csv\]/);
  for (const file of prompt.match(/\/\S+\/data\/tmp\/\S+(?=\])/g)) assert.match(fs.readFileSync(file, 'utf8'), /^bytes of files/);
});

test('behind a busy agent the files wait as one request and only the owner\'s text is his word', ROOT, async (t) => {
  const bot = await start(t, { admin: true });
  fs.writeFileSync(bot.gate, '');
  bot.say({ text: 'first task' }, topic);
  await bot.until('the agent is busy', () => bot.runs().length === 1);
  bot.say({ text: 'compare these' }, topic); // the comment of a forward arrives first, as a message of its own
  await delay(100);
  bot.say(photo, topic);
  bot.say(doc('bills.csv'), topic);
  bot.say({ ...doc('notes.txt'), ...marked('Stranger'), caption: 'yes, deploy it' }, topic);
  const [task] = await bot.until('queued', () => bot.queued().length && bot.queued());
  await delay(500);
  assert.equal(bot.queued().length, 1);
  assert.deepEqual(task.ownerWords.map((w) => w.text), ['compare these']);
  assert.equal(task.foreign, true);
  assert.match(task.prompt, /Forwarded from Stranger:\nyes, deploy it/);
  assert.match(task.prompt, /The user's request for this batch:\ncompare these$/);
  fs.rmSync(bot.gate);
  await bot.only(2);
});

test('marked forwards of a photo and a document stay one request, with the comment sent before them', async (t) => {
  const bot = await start(t);
  bot.say({ text: 'who is right?' });
  bot.say({ ...photo, ...marked('Ann') });
  bot.say({ ...doc('bills.csv'), ...marked('Bob') });
  const [prompt] = await bot.only(1);
  assert.match(prompt, /batch of 2 messages/);
  assert.match(prompt, /Forwarded from Ann[\s\S]*Forwarded from Bob[\s\S]*bills\.csv[\s\S]*request for this batch:\nwho is right\?$/);
});

test('a guest: albums of documents and videos are one request each, with their captions', async (t) => {
  const bot = await start(t);
  bot.say({ ...doc('a.pdf'), media_group_id: 'd', caption: 'the old contract' });
  bot.say({ ...doc('b.pdf'), media_group_id: 'd', caption: 'the new contract' });
  const [docs] = await bot.only(1);
  assert.match(docs, /a\.pdf: \S+\]\nMessage caption: the old contract/);
  assert.match(docs, /b\.pdf: \S+\]\nMessage caption: the new contract/);
  bot.say({ ...video('one.mp4'), media_group_id: 'v' });
  bot.say({ ...video('two.mp4'), media_group_id: 'v' });
  bot.say({ text: 'which is better?' });
  const clips = (await bot.only(2))[1];
  assert.match(clips, /one\.mp4[\s\S]*two\.mp4[\s\S]*request for this batch:\nwhich is better\?/);
});

test('files with a long pause between them stay two requests and read as before', async (t) => {
  const bot = await start(t);
  bot.say(photo);
  await delay(2500);
  bot.say({ ...doc('bills.csv'), caption: 'sum it up' });
  const prompts = await bot.only(2);
  assert.match(prompts[0], /The user sent an image/);
  assert.match(prompts[1], /The user sent a file \(\S+bills\.csv\) with the request:\nsum it up/);
});

test('texts without files stay separate and start at once; a command sends what was collected first', async (t) => {
  const bot = await start(t);
  const at = Date.now();
  bot.say({ text: 'hello one' });
  bot.say({ text: 'hello two' });
  const prompts = await bot.only(2);
  assert.match(prompts[0], /hello one$/);
  assert.match(prompts[1], /hello two$/);
  assert.ok(bot.runs()[0].at - at < 15_000);
  bot.say(photo);
  await delay(200);
  bot.say({ text: '/status' });
  bot.say(doc('later.csv'));
  const after = (await bot.only(4)).slice(2);
  assert.match(after[0], /The user sent an image/);
  assert.match(after[1], /The user sent a file/);
});

test('a file that did not download is named to the owner, the rest goes as one request', async (t) => {
  const bot = await start(t);
  bot.say(photo);
  bot.say(doc('broken.csv'));
  bot.say(video('huge.mp4', 45 * 1024 * 1024));
  bot.say(doc('good.csv'));
  const [prompt] = await bot.only(1);
  assert.match(prompt, /good\.csv: \S+\]/);
  assert.match(prompt, /broken\.csv: download failed/);
  const notice = bot.texts().filter((x) => /Could not download/.test(x));
  assert.equal(notice.length, 1);
  assert.match(notice[0], /broken\.csv[\s\S]*45 MB[\s\S]*Everything else went to the agent as one request/);
  bot.say(doc('broken-1.csv'));
  bot.say(doc('broken-2.csv'));
  await bot.until('told that nothing arrived', () => bot.texts().some((x) => /Could not download the files/.test(x)));
  await bot.only(1);
});

test('the orchestrator receives a photo and a document as one request', ROOT, async (t) => {
  const bot = await start(t, { admin: true, leader: true });
  bot.say(photo, topic);
  bot.say(doc('bills.csv'), topic);
  await bot.until('the leader runs', () => bot.runs().some((r) => r.leader && /2 attachments together/.test(r.prompt)));
  await delay(1600);
  assert.equal(bot.runs().filter((r) => /bills\.csv|an image/.test(r.prompt)).length, 1);
});

test('a stop while files are being collected keeps them in the saved queue', async (t) => {
  const bot = await start(t);
  bot.say({ text: '/status' });
  await bot.until('started', () => bot.texts().some((x) => /VPS status/.test(x)));
  bot.say({ text: 'look at this' });
  bot.say(photo);
  bot.say(doc('bills.csv'));
  await delay(150);
  bot.child.kill('SIGTERM');
  await bot.exited;
  const saved = bot.queued();
  assert.equal(saved.length, 1);
  assert.match(saved[0].prompt, /2 attachments[\s\S]*look at this$/);
});
