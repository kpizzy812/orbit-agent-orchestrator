import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

const skip = process.platform === 'win32' && 'fake CLI needs a shebang';
const report = ['The import of user_accounts works again.', ...Array.from({ length: 90 }, (_, i) => `Paragraph ${i} explains one more detail of the change in plain words.`), 'Shall I open it to everybody?'].join('\n\n');

// Telegram refuses the folded block (an old Bot API server, an unexpected markup): the whole reply still arrives.
for (const refused of ['sendRichMessage', 'sendRichMessage and HTML']) {
  test(`Telegram rejects ${refused}: the reply arrives as ordinary text, all of it`, { skip }, async t => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-fold-'));
    const dir = path.join(home, 'data'), cli = path.join(home, 'cli.mjs');
    for (const p of [dir, path.join(home, 'projects', 'app')]) fs.mkdirSync(p, { recursive: true });
    fs.writeFileSync(cli, `#!/usr/bin/env node
process.stdin.on('data', () => {});
await new Promise(r => { process.stdin.on('end', r); setTimeout(r, 500); });
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'c' }));
console.log(JSON.stringify({ type: 'result', is_error: false, result: ${JSON.stringify(report)}, session_id: 'c' }));
`, { mode: 0o700 });
    fs.writeFileSync(path.join(home, 'admin.env'), '');
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ currentProject: 'app', currentAgent: 'claude', onboarding: { step: 'done' } }));
    const child = spawn(process.execPath, [path.resolve('src/bot/bot.mjs')], { cwd: home, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      env: { HOME: home, PATH: process.env.PATH, OWNER_ID: '123', PROJECTS_DIR: path.join(home, 'projects'), CLAUDE_BIN: cli, DEFAULT_AGENT: 'claude', ORBIT_LANG: 'en',
        AGY_WORKER_MODE: '1', AGY_ADMIN_MODE: '1', AGY_BOT_DATA_DIR: dir, AGY_ADMIN_ENV_FILE: path.join(home, 'admin.env'), ORBIT_CLI_UPDATE: 'off', ORBIT_UPDATE_CHECK: 'off' } });
    t.after(async () => {
      if (child.exitCode === null) await new Promise(resolve => { child.once('exit', resolve); child.kill(); });
      fs.rmSync(home, { recursive: true, force: true });
    });
    const delivered = []; let errors = '', tried = 0;
    child.stderr.on('data', c => { errors += c; });
    child.on('message', m => {
      if (m.type !== 'request') return;
      const rich = m.method === 'sendRichMessage', html = m.payload?.parse_mode === 'HTML' && /Paragraph/.test(m.payload.text || '');
      if (rich) tried++;
      if (rich || (html && refused.includes('HTML'))) return child.send({ type: 'response', id: m.id, result: { ok: false, error_code: 400, description: 'Bad Request: can\'t parse entities' } });
      if (m.method === 'sendMessage') delivered.push(m.payload);
      child.send({ type: 'response', id: m.id, result: { ok: true, result: { message_id: delivered.length + 1 } } });
    });
    child.send({ type: 'update', update: { message: { chat: { id: 123, type: 'private' }, from: { id: 123 }, text: 'check the import', message_id: 1 } } });
    const all = () => delivered.map(m => m.text).join('\n');
    for (const end = Date.now() + 30_000; !/✅ app/.test(all()); await delay(100)) assert.ok(Date.now() < end, `nothing arrived:\n${errors}\n${all().slice(-500)}`);
    assert.ok(tried > 0, 'the folded form was tried first');
    for (let i = 0; i < 90; i++) assert.ok(all().includes(`Paragraph ${i} explains`), `paragraph ${i}`);
    assert.ok(all().includes('Shall I open it to everybody?'));
    assert.doesNotMatch(all(), /<\/?details|<\/?summary|user\\_accounts/);
    assert.ok(delivered.every(m => m.text.length <= 4096));
    assert.ok(delivered.at(-1).reply_markup, 'the buttons come with the last part');
  });
}
