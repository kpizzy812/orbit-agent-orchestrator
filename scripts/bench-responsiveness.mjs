#!/usr/bin/env node
// Usage: node scripts/bench-responsiveness.mjs <bot-dir> [state.json to seed]
// Spawns a worker bot against a fake gateway and measures, in ms, how long the owner waits for
// (a) answerCallbackQuery after a button press and (b) the first reply to a text message,
// with a slow `agy models` (2s, like the real CLI) and a production-sized state file.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const botDir = path.resolve(process.argv[2] || '.');
const seed = process.argv[3];
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bench-'));
const projects = path.join(home, 'projects'); const data = path.join(home, 'data');
fs.mkdirSync(projects); fs.mkdirSync(data);
const fake = path.join(home, 'fake-agy.mjs');
fs.writeFileSync(fake, `#!/usr/bin/env node
const a = process.argv.slice(2);
if (a[0] === 'models') { const end = Date.now() + 2000; while (Date.now() < end); console.log('model-a\\tModel A'); process.exit(0); }
console.log(JSON.stringify({ event: 'result', result: { response: 'ok', status: 'SUCCESS' } }));
`, { mode: 0o700 });
const envFile = path.join(home, '.env'); fs.writeFileSync(envFile, `DEFAULT_AGENT=agy\nAGY_BIN=${fake}\n`);
if (seed) {
  const s = JSON.parse(fs.readFileSync(seed, 'utf8'));
  s.currentAgent = 'agy'; for (const c of Object.values(s.contexts || {})) if (c && typeof c === 'object' && 'agentId' in c) c.agentId = 'agy';
  fs.writeFileSync(path.join(data, 'state.json'), JSON.stringify(s));
}
const child = spawn(process.execPath, [path.join(botDir, 'bot.mjs')], {
  cwd: home, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  env: { HOME: home, PATH: process.env.PATH, AGY_WORKER_MODE: '1', AGY_ADMIN_MODE: '1', AGY_ADMIN_ENV_FILE: envFile,
    AGY_BOT_DATA_DIR: data, OWNER_ID: '123', PROJECTS_DIR: projects, DEFAULT_AGENT: 'agy', AGY_BIN: fake },
});
let errs = ''; child.stderr.on('data', (c) => { errs += c; });
const waiters = [];
child.on('message', (r) => {
  if (r.type !== 'request') return;
  const result = r.method === 'getFile' ? { file_path: 'x.oga' } : { message_id: 50 };
  child.send({ type: 'response', id: r.id, result: r.method === 'downloadFile' ? '' : { ok: true, result } });
  for (const w of [...waiters]) if (w.match(r)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(performance.now()); }
});
const waitFor = (match, ms = 30000) => new Promise((resolve, reject) => {
  waiters.push({ match, resolve }); setTimeout(() => reject(new Error('timeout')), ms).unref();
});
const chat = { id: 123, type: 'private' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function timeIt(send, match) {
  const p = waitFor(match); const t0 = performance.now(); send(); return (await p) - t0;
}
const cb = (data, id) => () => child.send({ type: 'update', update: { callback_query: { id: `cb-${id}`, from: { id: 123 }, data, message: { chat, message_id: 100 } } } });
const isAck = (r) => r.method === 'answerCallbackQuery';
await sleep(1500); // startup
const out = {};
const isResult = (r) => r.method === 'editMessageText' || r.method === 'sendMessage';
for (const [name, data] of [['models (cold cache)', 'models'], ['menu', 'menu'], ['status', 'status'], ['agents', 'agents'], ['diff', 'diff'], ['chats', 'chats']]) {
  const t0 = performance.now(); const ack = waitFor(isAck); const res = waitFor(isResult);
  cb(data, name)();
  out[`ack    ${name}`] = (await ack) - t0; out[`result ${name}`] = (await res) - t0; await sleep(2500);
}
// Event-loop lag while a burst of state-changing events arrives (what the next button press would wait behind).
{ const t0 = performance.now(); const p = waitFor(isAck);
  for (let i = 0; i < 40; i++) child.send({ type: 'update', update: { message: { chat, from: { id: 123 }, message_id: 100 + i, text: '/new' } } });
  cb('menu', 'burst')(); out['ack after 40-msg burst'] = (await p) - t0; await sleep(1500); }
out['text message → first reply'] = await timeIt(() => child.send({ type: 'update', update: { message: { chat, from: { id: 123 }, message_id: 7, text: 'hello' } } }), (r) => r.method === 'sendMessage');
child.kill();
const rows = Object.entries(out).map(([k, v]) => `${k.padEnd(36)} ${v.toFixed(0).padStart(6)} ms`);
console.log(`${botDir}\nstate seed: ${seed ? fs.statSync(seed).size + ' bytes' : 'none'}\n${rows.join('\n')}`);
if (errs.trim() && process.env.BENCH_DEBUG) console.error(errs);
fs.rmSync(home, { recursive: true, force: true });
process.exit(0);
