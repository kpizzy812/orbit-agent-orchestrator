import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

// The admin worker is root; any other user is a client, whose Codex window is not read.
const skip = process.getuid?.() !== 0;

test('the bot journals two parallel Codex runs with the window around them, and answers /usage week', { skip, timeout: 60_000 }, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-usage-codex-')), dir = path.join(home, 'data');
  fs.mkdirSync(path.join(home, 'projects/app'), { recursive: true });
  fs.mkdirSync(path.join(home, 'projects/game'), { recursive: true });
  fs.mkdirSync(dir);
  const script = (name, body) => { const file = path.join(home, name); fs.writeFileSync(file, `#!/usr/bin/env node\n${body}`, { mode: 0o700 }); return file; };
  // Codex sessions run through Claude Code and the proxy; this stands in for that CLI.
  const claude = script('claude-cli.mjs', `
const say = (o) => console.log(JSON.stringify(o));
const session_id = 'cx-' + process.pid;
say({ type: 'system', subtype: 'init', session_id, model: 'gpt-6.3-astra' });
await new Promise(r => setTimeout(r, 1200));
say({ type: 'result', is_error: false, result: 'PRIVATE answer', session_id, num_turns: 2, total_cost_usd: 9, usage: { input_tokens: 1000, output_tokens: 50, cache_read_input_tokens: 200 },
  modelUsage: { 'gpt-6.3-astra': { inputTokens: 1000, outputTokens: 50, cacheReadInputTokens: 200, costUSD: 9 } } });
process.exit(0);`);
  const codex = script('codex-cli.mjs', `
import readline from 'node:readline';
if (process.argv[2] !== 'app-server') process.exit(1);
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.id === 1) console.log(JSON.stringify({ id: 1, result: {} }));
  if (m.id === 2) console.log(JSON.stringify({ id: 2, result: { rateLimits: { primary: { usedPercent: 66, windowDurationMins: 10080, resetsAt: Math.round(Date.now() / 1000) + 86400 } } } }));
});`);
  // Antigravity: a run of its own and `usage --json`, which reports what is left of each window.
  const agy = script('agy-cli.mjs', `
const say = (o) => console.log(JSON.stringify(o));
if (process.argv[2] === 'usage') say({ status: 'SUCCESS', command: { data: { groups: [{ name: 'Gemini Models', buckets: [{ id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.82, reset_time: new Date(Date.now() + 86400000).toISOString() }] }] } } });
else say({ event: 'result', result: { conversation_id: 'agy-1', status: 'SUCCESS', response: 'PRIVATE answer', usage: { input_tokens: 300, output_tokens: 20 } } });`);
  fs.writeFileSync(path.join(home, 'admin.env'), '');
  const job = (id, projectKey) => ({ queued: [{ id, jobKey: `j${id}`, chatId: 123, threadId: 0, projectKey, agentId: 'codex', workdir: path.join(home, 'projects', projectKey), explicitConvId: null,
    prompt: 'PRIVATE words: fix the bug', displayTitle: 'PRIVATE words', parallelInTopic: true }] });
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ currentProject: 'app', currentAgent: 'codex', onboarding: { step: 'done' }, jobs: { j1: job(1, 'app'), j2: job(2, 'game'), j3: { queued: [{ ...job(3, 'app').queued[0], agentId: 'agy' }] } } }));
  const child = spawn(process.execPath, [path.resolve('src/bot/bot.mjs')], { cwd: home, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    env: { HOME: home, PATH: process.env.PATH, TMPDIR: home, OWNER_ID: '123', PROJECTS_DIR: path.join(home, 'projects'), CLAUDE_BIN: claude, CODEX_BIN: codex, AGY_BIN: agy, CODEX_CLAUDE_PROXY_URL: 'http://127.0.0.1:9',
      DEFAULT_AGENT: 'codex', ORBIT_LANG: 'en', AGY_WORKER_MODE: '1', AGY_ADMIN_MODE: '1', AGY_BOT_DATA_DIR: dir, AGY_ADMIN_ENV_FILE: path.join(home, 'admin.env') } });
  t.after(async () => {
    if (child.exitCode === null) await new Promise((resolve) => { child.once('exit', resolve); child.kill('SIGKILL'); });
    fs.rmSync(home, { recursive: true, force: true });
  });
  let errors = '';
  const sent = [];
  child.stderr.on('data', (c) => { errors += c; });
  child.on('message', (m) => {
    if (m.type !== 'request') return;
    if (/^send/.test(m.method)) sent.push(JSON.stringify(m.payload));
    child.send({ type: 'response', id: m.id, result: { ok: true, result: { message_id: m.id } } });
  });
  const waitFor = async (fn) => {
    for (const end = Date.now() + 25_000; Date.now() < end; await delay(50)) { const v = fn(); if (v) return v; }
    throw new Error(`Timed out. stderr:\n${errors}\nsent:${sent.join('\n')}`);
  };
  const file = path.join(dir, 'usage/ledger.jsonl');
  const text = await waitFor(() => { const s = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''; return s.split('\n').length > 3 && s; });
  assert.doesNotMatch(text, /PRIVATE/);
  const all = text.trim().split('\n').map((l) => JSON.parse(l));
  const [own] = all.filter((r) => r.agent === 'agy');
  assert.deepEqual([own.kind, own.tok.input, own.ag.before.windows.gemini.week.u, own.ag.after.windows.gemini.week.u], ['run', 300, 0.18, 0.18]);
  const lines = all.filter((r) => r.agent === 'codex');
  assert.deepEqual(lines.map((r) => r.project).sort(), ['app', 'game']);
  for (const r of lines) {
    assert.deepEqual([r.agent, r.model, r.usd, r.type, r.tok.input, r.tok.cacheRead], ['codex', 'gpt-6.3-astra', 0, 'bug', 1000, 200]);
    assert.deepEqual([r.cx.u0, r.cx.u1, r.cx.shared], [0.66, 0.66, true]);
    assert.ok(r.cx.r1 > Date.now() / 1000);
  }
  child.send({ type: 'update', update: { message: { chat: { id: 123, type: 'private' }, from: { id: 123 }, text: '/usage week', message_id: 77 } } });
  const reply = await waitFor(() => sent.find((s) => /Limits over 7 days/.test(s)));
  assert.match(reply, /Codex: 66% of the week spent, 34% left/);
  assert.match(reply, /usage_week/);
  assert.match(reply, /Antigravity: Gemini: 18% of the week spent, 82% left/);
});
