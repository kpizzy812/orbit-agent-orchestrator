// The whole path through the real bot process: task -> agent run -> proof card -> buttons.
// Skipped until bot.mjs is connected to the card (docs/specs/proof-card.md).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawn } from 'node:child_process';

const botPath = fileURLToPath(new URL('../src/bot/bot.mjs', import.meta.url));
const skip = fs.readFileSync(botPath, 'utf8').includes("from './proof-card.mjs'") ? false : 'bot.mjs is not wired to the proof card yet';

// First run: edits a file and "runs" a failing test. Later runs only answer.
const AGENT = `#!/usr/bin/env node
import fs from 'node:fs';
const out = (x) => process.stdout.write(JSON.stringify(x) + '\\n');
const again = fs.existsSync(process.env.HOME + '/second');
fs.writeFileSync(process.env.HOME + '/second', process.argv.join(' '));
out({ event: 'init', conversation_id: 'conv-1' });
if (!again) {
  await new Promise((r) => setTimeout(r, 700));
  fs.writeFileSync('a.txt', 'two\\n');
  const step = (state, extra) => out({ event: 'step_update', step_update: { conversation_id: 'conv-1', step_index: 1, state, step_type: 'tool', tool_name: 'run_command', tool_info: { parameters: { CommandLine: 'npm test' }, ...extra } } });
  step('ACTIVE');
  step('DONE', { output: 'Command exited with code 1.\\n\\nCommand output:\\n# pass 4\\n# fail 1\\n' });
}
out({ event: 'result', result: { conversation_id: 'conv-1', response: again ? 'Just an answer.' : 'The page is ready, all tests pass.', status: 'SUCCESS' } });
`;

test('a coding task ends in a card that contradicts a wrong report; its buttons work', { skip, timeout: 60_000 }, async (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-proof-bot-')));
  const demo = path.join(home, 'projects', 'demo'), data = path.join(home, '.local/share/agy-bot'), bin = path.join(home, 'agent.mjs');
  fs.mkdirSync(demo, { recursive: true });
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'state.json'), JSON.stringify({ onboarding: { step: 'done' } }));
  fs.writeFileSync(bin, AGENT, { mode: 0o700 });
  fs.writeFileSync(path.join(demo, 'a.txt'), 'one\n');
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: demo, stdio: 'ignore' });
  git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'start');

  const child = spawn(process.execPath, [botPath], { cwd: home, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    env: { HOME: home, PATH: process.env.PATH, ORBIT_LANG: 'en', AGY_WORKER_MODE: '1', OWNER_ID: '123', PROJECTS_DIR: path.dirname(demo), DEFAULT_PROJECT: 'demo', DEFAULT_AGENT: 'agy', AGY_BIN: bin } });
  let stderr = '', messageId = 100;
  child.stderr.on('data', (b) => { stderr += b; });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) { const gone = new Promise((r) => child.once('exit', r)); child.kill(); await gone; }
    fs.rmSync(home, { recursive: true, force: true });
  });
  const seen = [], waiting = [];
  child.on('message', (m) => {
    if (m.type !== 'request') return;
    const id = ++messageId;
    seen.push({ method: m.method, id, ...m.payload });
    child.send({ type: 'response', id: m.id, result: { ok: true, result: { message_id: id } } });
    for (const w of [...waiting]) w();
  });
  const until = (what, find) => new Promise((resolve, reject) => {
    const check = () => { const hit = seen.find(find); if (hit) { clearTimeout(timer); waiting.splice(waiting.indexOf(check), 1); resolve(hit); } };
    const timer = setTimeout(() => reject(new Error(`no ${what}; saw ${seen.map((s) => `${s.method}: ${String(s.text ?? s.rich_message?.markdown ?? '').slice(0, 60)}`).join(' | ')}; ${stderr}`)), 20_000);
    waiting.push(check);
    check();
  });
  const chat = { id: 123, type: 'private' }, from = { id: 123 };
  const tap = (card, action) => child.send({ type: 'update', update: { callback_query: { id: `cb-${action}`, from, data: `pf:${action}:1`,
    message: { chat, message_id: card.id, reply_markup: card.reply_markup } } } });

  child.send({ type: 'update', update: { message: { chat, from, text: 'Make the page', message_id: 1 } } });
  const card = await until('card', (m) => m.method === 'sendMessage' && /Something does not add up/.test(m.text));
  assert.match(card.text, /all tests pass[\s\S]*npm test[\s\S]*exit code 1 · passed 4, failed 1[\s\S]*Files changed: 1[\s\S]*Not committed: a\.txt[\s\S]*Full reply/);
  assert.equal(card.parse_mode, 'HTML');
  assert.equal(seen.some((m) => m.method === 'sendRichMessage'), false, 'one compact message, not two');

  tap(card, 'd');
  assert.match((await until('diff', (m) => m.method === 'sendMessage' && /language-diff/.test(m.text ?? ''))).text, /-one\n\+two/);
  tap(card, 'f');
  const redrawn = await until('buttons', (m) => m.method === 'editMessageReplyMarkup' && m.message_id === card.id);
  assert.deepEqual(redrawn.reply_markup.inline_keyboard.flat().map((b) => b.callback_data).filter((x) => x?.startsWith('pf:')), ['pf:d:1']);
  const reply = await until('plain answer', (m) => m.method === 'sendRichMessage');
  assert.match(reply.rich_message.markdown, /Just an answer/); // nothing to prove: no card
  const args = fs.readFileSync(path.join(home, 'second'), 'utf8');
  assert.match(args, /--conversation conv-1/);
  assert.match(args, /failed checks: `npm test`/);
});
