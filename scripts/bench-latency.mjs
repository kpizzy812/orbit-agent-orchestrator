#!/usr/bin/env node
// UI latency benchmark: how fast does the bot react to a button tap and to an incoming message, idle and under load?
// Runs the real bot as a gateway worker (the production topology) against a mock gateway with a fixed Telegram RTT.
// Agents are a fake CLI that streams tool events like a busy session. No network, no real agent, no real Telegram.
//
//   node scripts/bench-latency.mjs [--sessions 8] [--rtt 60] [--probes 40] [--state copy-of-state.json] [--bot path/to/bot.mjs]
//
// Reports p50/p95/max (ms, measured inside the worker boundary, i.e. without the final hop to Telegram) of:
//   ack     callback update -> answerCallbackQuery leaves the worker
//   reply   text/voice update -> first request the bot makes for that chat (typing, reaction, message)
//   lag     event-loop delay of the worker (perf_hooks histogram)
// --state seeds the worker with a copy of a real state.json (jobs, queues and timers are stripped, nothing runs).
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : def;
};
const SESSIONS = Number(arg('sessions', 8));
const RTT = Number(arg('rtt', 60));
const PROBES = Number(arg('probes', 24));
const TICK = Number(arg('tick', 80));
const STATE = arg('state', '');
const BOT = path.resolve(arg('bot', fileURLToPath(new URL('../src/bot/bot.mjs', import.meta.url))));
const JSON_OUT = process.argv.includes('--json');
const PROFILE = arg('cpu-prof', '');
// --limit models Telegram flood control: a group accepts ~20 messages/edits a minute, then answers 429 retry_after.
const LIMIT = process.argv.includes('--limit');
const GROUP_PER_MIN = Number(arg('group-per-min', 20));
if (process.getuid?.() !== 0) { console.error('Run as root: the admin worker topology requires it.'); process.exit(1); }

const OWNER = 424242; // fake ids, short on purpose (privacy lint)
const GROUP = -424243;
const owner = { id: OWNER, language_code: 'en', is_bot: false, first_name: 'Owner' };
const privateChat = { id: OWNER, type: 'private' };
const group = { id: GROUP, type: 'supergroup', is_forum: true, title: 'Bench' };

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-bench-'));
const data = path.join(dir, 'data');
const projects = path.join(dir, 'projects');
const cli = path.join(dir, 'agent.mjs');
const preload = path.join(dir, 'preload.mjs');
const envFile = path.join(dir, 'admin.env');
await fs.mkdir(data, { recursive: true });
for (let i = 0; i < SESSIONS + 2; i++) {
  const p = path.join(projects, `p${i}`);
  await fs.mkdir(p, { recursive: true });
  execFileSync('git', ['init', '-q', p]);
}
await fs.writeFile(envFile, 'ORBIT_UPDATE_CHECK=off\n');

let seed = { onboarding: { step: 'done' }, currentProject: 'p0', currentAgent: 'claude', setupSeen: true };
if (STATE) {
  const real = JSON.parse(await fs.readFile(STATE, 'utf8'));
  for (const key of ['jobs', 'limitQueue', 'pendingAction', 'deploymentWatches', 'loops', 'batches', 'msgRoutes']) delete real[key];
  if (real.orchestra) {
    real.orchestra.chatId = OWNER; real.orchestra.threadId = 0;
    for (const key of ['timers', 'scheduled', 'watch']) delete real.orchestra[key];
  }
  real.contexts = {};
  seed = { ...real, ...seed, ownerLocale: 'en' };
}
await fs.writeFile(path.join(data, 'state.json'), JSON.stringify(seed));

// Fake CLI: "LOAD" prompts stream tool calls until killed; anything else answers after a short think.
await fs.writeFile(cli, `#!${process.execPath}
const args = process.argv.slice(2);
if (args.includes('models') || args.includes('--version') || args[0] === 'auth') { console.log('claude-sonnet\\tSonnet'); process.exit(0); }
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const run = (prompt) => {
  out({ type: 'system', subtype: 'init', session_id: 'bench-' + process.pid, model: 'claude-sonnet' });
  if (/LOAD/.test(prompt)) {
    let n = 0;
    setInterval(() => {
      n++;
      out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't' + n, name: 'Bash', input: { command: 'npm test -- step ' + n } }] } });
      if (n % 5 === 0) out({ type: 'assistant', message: { content: [{ type: 'text', text: 'Progress note ' + n + ' '.repeat(200) }] } });
    }, ${TICK});
  } else setTimeout(() => out({ type: 'result', subtype: 'success', result: 'ok', session_id: 'bench-' + process.pid }), 300);
};
const i = args.indexOf('-p');
const inline = i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : null;
if (inline) run(inline);
else {
  let buf = '';
  process.stdin.on('data', (c) => {
    buf += c; let k;
    while ((k = buf.indexOf('\\n')) >= 0) {
      const line = buf.slice(0, k); buf = buf.slice(k + 1);
      try { const m = JSON.parse(line).message; run(typeof m.content === 'string' ? m.content : m.content.map(x => x.text || '').join(' ')); } catch {}
    }
  });
}
`, { mode: 0o700 });

// Preload: event-loop histogram + no network except the STT mock.
await fs.writeFile(preload, `
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
const h = monitorEventLoopDelay({ resolution: 5 });
h.enable();
let blocks = 0, last = performance.now();
setInterval(() => { const now = performance.now(); if (now - last > 60) blocks++; last = now; }, 10).unref();
process.on('message', (m) => {
  if (m?.bench === 'reset') { h.reset(); blocks = 0; }
  if (m?.bench === 'stats') process.send({ bench: 'stats', p50: h.percentile(50) / 1e6, p99: h.percentile(99) / 1e6, max: h.max / 1e6, mean: h.mean / 1e6, blocks });
});
globalThis.fetch = async (url, opts) => {
  if (String(url).includes('/audio/transcriptions')) { await delay(700); return Response.json({ text: 'Voice request' }); }
  throw new Error('bench: network disabled');
};
`);

const child = spawn(process.execPath, [...(PROFILE ? ['--cpu-prof', `--cpu-prof-dir=${PROFILE}`] : []), '--import', preload, BOT], {
  cwd: dir,
  env: { HOME: dir, PATH: process.env.PATH, AGY_WORKER_MODE: '1', AGY_ADMIN_MODE: '1', OWNER_ID: String(OWNER),
    AGY_BOT_DATA_DIR: data, AGY_ADMIN_ENV_FILE: envFile, STT_API_KEY: 'bench', PROJECTS_DIR: projects,
    AGY_WORKTREES_DIR: path.join(dir, 'worktrees'), DEFAULT_AGENT: 'claude', CLAUDE_BIN: cli, AGY_BIN: cli,
    CODEX_BIN: '/nonexistent', GEMINI_BIN: '/nonexistent', ORBIT_LANG: 'en', ORBIT_UPDATE_CHECK: 'off', TMPDIR: path.join(dir, 'tmp') },
  stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
});
await fs.mkdir(path.join(dir, 'tmp'), { recursive: true });
let log = '';
child.stdout.on('data', (c) => { log += c; });
child.stderr.on('data', (c) => { log += c; });
const cleanup = async () => {
  if (child.exitCode === null) { child.kill('SIGTERM'); await new Promise((r) => child.once('exit', r)); }
  try { execFileSync('pkill', ['-f', cli]); } catch {}
  await fs.rm(dir, { recursive: true, force: true });
};
process.on('SIGINT', () => cleanup().then(() => process.exit(130)));

// Mock gateway: every request is answered after RTT; requests are recorded with their arrival time.
const requests = [];
let limitedCount = 0;
const sentAt = new Map();
function floodWait(method, payload) {
  if (!['sendMessage', 'editMessageText', 'sendDocument', 'sendPhoto', 'deleteMessage', 'editMessageReplyMarkup'].includes(method)) return 0;
  const chat = String(payload?.chat_id);
  if (!chat.startsWith('-')) return 0;
  const now = Date.now();
  const times = (sentAt.get(chat) || []).filter((x) => now - x < 60_000);
  sentAt.set(chat, times);
  if (times.length >= GROUP_PER_MIN) return Math.max(1, Math.ceil((times[0] + 60_000 - now) / 1000));
  times.push(now);
  return 0;
}
let msgId = 1000;
const statsWaiters = [];
child.on('message', (m) => {
  if (m?.bench === 'stats') { statsWaiters.shift()?.(m); return; }
  if (m?.type !== 'request') return;
  const entry = { at: performance.now(), method: m.method, payload: m.payload };
  requests.push(entry);
  const flood = LIMIT && floodWait(m.method, m.payload);
  if (flood) {
    entry.limited = true; limitedCount++;
    setTimeout(() => { if (child.connected) child.send({ type: 'response', id: m.id, result: { ok: false, error_code: 429, description: `Too Many Requests: retry after ${flood}`, parameters: { retry_after: flood } } }, () => {}); }, RTT);
    return;
  }
  let result = true;
  if (['sendMessage', 'sendDocument', 'sendPhoto'].includes(m.method)) result = { message_id: ++msgId, chat: { id: m.payload.chat_id }, text: m.payload.text };
  else if (m.method === 'editMessageText') result = { message_id: m.payload.message_id };
  else if (m.method === 'getFile') result = { file_id: m.payload.file_id, file_path: `${m.payload.file_id}.ogg` };
  else if (m.method === 'createForumTopic') result = { message_thread_id: 900 + msgId++, name: m.payload.name };
  else if (m.method === 'getMe') result = { id: 1, is_bot: true, first_name: 'Bench' };
  else if (m.method === 'getChat') result = { id: m.payload.chat_id, type: 'supergroup', is_forum: true };
  const reply = m.method === 'downloadFile' ? Buffer.alloc(2000, 1).toString('base64') : { ok: true, result };
  setTimeout(() => { if (child.connected) child.send({ type: 'response', id: m.id, result: reply }, () => {}); }, RTT);
});

let updateId = 1;
let inMsg = 50000;
const send = (update) => { child.send({ type: 'update', update: { update_id: updateId++, ...update } }); return performance.now(); };
const text = (chat, threadId, body) => send({ message: { message_id: ++inMsg, from: owner, chat, date: Math.floor(Date.now() / 1000), text: body,
  ...(threadId ? { message_thread_id: threadId, is_topic_message: true } : {}) } });
const voice = (chat, threadId) => send({ message: { message_id: ++inMsg, from: owner, chat, date: Math.floor(Date.now() / 1000),
  voice: { file_id: `v${inMsg}`, duration: 3 }, ...(threadId ? { message_thread_id: threadId, is_topic_message: true } : {}) } });
let cqSeq = 0;
const tap = (chat, threadId, dataValue) => {
  const id = `cq${++cqSeq}`;
  const at = send({ callback_query: { id, from: owner, data: dataValue, chat_instance: '1',
    message: { message_id: msgId, chat, date: 0, ...(threadId ? { message_thread_id: threadId, is_topic_message: true } : {}) } } });
  return { id, at };
};
const stats = () => new Promise((r) => { statsWaiters.push(r); child.send({ bench: 'stats' }); });
async function waitFor(fn, ms = 15000) {
  const until = performance.now() + ms;
  while (performance.now() < until) {
    const hit = requests.find(fn);
    if (hit) return hit;
    if (child.exitCode !== null) throw new Error(`bot exited:\n${log.slice(-3000)}`);
    await delay(2);
  }
  return null;
}
const pct = (xs, p) => {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
};
const summary = (xs) => ({ n: xs.length, p50: Math.round(pct(xs, 50)), p95: Math.round(pct(xs, 95)), max: Math.round(Math.max(...xs)) });

// A miss (no response within the window) counts as the window itself, so p95 cannot look good by dropping samples.
const VIEW_WINDOW = 10000, REPLY_WINDOW = 20000;
// The owner's pace: a tap every ~2.5 s, one in four inside the forum group (~6 group actions a minute, a busy but human rate).
const TAP_GAP = Number(arg('tap-gap', 2200));
const kind = (chat) => (chat.type === 'private' ? 'private' : 'group');
async function probeTaps(count, chats) {
  const out = { ack: { private: [], group: [] }, view: { private: [], group: [] }, miss: 0 };
  const menus = ['menu', 'status', 'models', 'chats', 'projects'];
  for (let i = 0; i < count; i++) {
    const [chat, threadId] = chats[i % chats.length];
    const before = requests.length;
    const { id, at } = tap(chat, threadId, menus[i % menus.length]);
    const ack = await waitFor((r) => r.method === 'answerCallbackQuery' && r.payload.callback_query_id === id);
    out.ack[kind(chat)].push(ack ? ack.at - at : 15000);
    const view = await waitFor((r) => requests.indexOf(r) >= before && !r.limited && ['editMessageText', 'sendMessage'].includes(r.method) && r.payload.chat_id === chat.id &&
      (r.method === 'sendMessage' || r.payload.message_id === msgIdAtTap(r, at)), VIEW_WINDOW);
    if (!view) { out.miss++; (out.missed ||= []).push(`${kind(chat)}:${menus[i % menus.length]}`); }
    out.view[kind(chat)].push(view ? view.at - at : VIEW_WINDOW);
    await delay(TAP_GAP + (i % 3) * 300);
  }
  return out;
}
const msgIdAtTap = (r) => r.payload.message_id; // any edit in that chat after the tap counts (the tapped message id is synthetic)

// A burst like the owner dictating: several texts and voices in a row (private chat and topics).
async function probeBurst(targets) {
  const out = { private: [], group: [], miss: 0 };
  const sent = [];
  for (let i = 0; i < targets.length; i++) {
    const [chat, threadId] = targets[i];
    const before = requests.length;
    const at = i % 3 === 2 ? voice(chat, threadId) : text(chat, threadId, `Quick question ${i}: what changed?`);
    sent.push({ chat, threadId, at, before });
    await delay(200);
  }
  for (const s of sent) {
    const hit = await waitFor((r) => requests.indexOf(r) >= s.before && !r.limited && r.payload?.chat_id === s.chat.id &&
      (s.threadId ? r.payload.message_thread_id === s.threadId : !r.payload.message_thread_id) &&
      ['sendChatAction', 'sendMessage', 'setMessageReaction', 'editMessageText'].includes(r.method), Math.max(1, s.at + REPLY_WINDOW - performance.now()));
    if (!hit) out.miss++;
    out[kind(s.chat)].push(hit ? hit.at - s.at : REPLY_WINDOW);
  }
  return out;
}

const results = {};
try {
  await delay(1500);
  if (child.exitCode !== null) throw new Error(`bot exited at boot:\n${log.slice(-3000)}`);
  const topic = (n) => [group, 100 + n];

  child.send({ bench: 'reset' });
  results.idleTaps = await probeTaps(8, [[privateChat, 0], [privateChat, 0], topic(SESSIONS), [privateChat, 0]]);
  results.idleBurst = await probeBurst([[privateChat, 0], topic(SESSIONS), [privateChat, 0], [privateChat, 0], topic(SESSIONS + 1), [privateChat, 0]]);
  results.idleLag = await stats();
  await delay(3000);

  for (let i = 0; i < SESSIONS; i++) text(group, 100 + i, `LOAD session ${i}: refactor everything`);
  let spawned = 0;
  for (let i = 0; i < 400 && spawned < SESSIONS; i++) {
    spawned = new Set(requests.filter((r) => r.method === 'sendMessage' && r.payload?.reply_markup?.inline_keyboard?.flat().some((b) => b.callback_data?.startsWith('stopj:'))).map((r) => r.payload.message_thread_id)).size;
    await delay(25);
  }
  // Sessions that just started spent the group's minute budget; probe in steady state, as the owner would meet it.
  await delay(Number(arg('warm', 60)) * 1000);
  child.send({ bench: 'reset' });
  const loadStart = requests.length, limitedStart = limitedCount;
  results.loadTaps = await probeTaps(PROBES, [[privateChat, 0], topic(SESSIONS), [privateChat, 0], [privateChat, 0], topic(0), [privateChat, 0], [privateChat, 0], [privateChat, 0]]);
  results.loadBurst = await probeBurst([[privateChat, 0], topic(SESSIONS + 1), [privateChat, 0], [privateChat, 0], topic(1), [privateChat, 0], [privateChat, 0], topic(2), [privateChat, 0]]);
  results.loadLag = await stats();
  results.loadRequests = requests.length - loadStart;
  results.loadLimited = limitedCount - limitedStart;
  results.sessionsStarted = spawned;
} finally {
  if (arg('dump', '')) await fs.writeFile(arg('dump', ''), requests.map((r) => JSON.stringify({ at: Math.round(r.at), m: r.method, chat: r.payload?.chat_id, th: r.payload?.message_thread_id, lim: r.limited || undefined, text: String(r.payload?.text || '').slice(0, 60) })).join('\n'));
  if (arg('log', '')) await fs.writeFile(arg('log', ''), log);
  await cleanup();
}

const fmt = (xs) => { const s = summary(xs); return `n=${String(s.n).padStart(3)} p50=${String(s.p50).padStart(6)} p95=${String(s.p95).padStart(6)} max=${String(s.max).padStart(6)}`; };
if (JSON_OUT) console.log(JSON.stringify(results));
else {
  const lag = (s) => `p50=${s.p50.toFixed(1)} p99=${s.p99.toFixed(1)} max=${s.max.toFixed(1)} ms, stalls>60ms=${s.blocks}`;
  console.log(`bot=${path.relative(process.cwd(), BOT)} sessions=${SESSIONS} (started ${results.sessionsStarted}) rtt=${RTT}ms tick=${TICK}ms limit=${LIMIT ? GROUP_PER_MIN + '/min/group' : 'off'} state=${STATE ? 'real copy' : 'minimal'}`);
  for (const phase of ['idle', 'load']) {
    const taps = results[`${phase}Taps`], burst = results[`${phase}Burst`];
    for (const k of ['private', 'group']) {
      console.log(`${phase} ${k.padEnd(7)} tap->ack     ${fmt(taps.ack[k])}`);
      console.log(`${phase} ${k.padEnd(7)} tap->view    ${fmt(taps.view[k])}`);
      console.log(`${phase} ${k.padEnd(7)} msg->reply   ${fmt(burst[k])}`);
    }
    console.log(`${phase} missed views: ${(taps.missed || []).join(' ') || '-'}`);
    console.log(`${phase} misses: views ${taps.miss}, replies ${burst.miss}; loop lag ${lag(results[`${phase}Lag`])}`);
  }
  console.log(`load: outgoing requests during probes ${results.loadRequests}, answered 429: ${results.loadLimited}`);
}
