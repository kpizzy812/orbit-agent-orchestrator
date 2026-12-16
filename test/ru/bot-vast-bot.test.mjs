// Private: the Russian locale of the bot (ORBIT_LANG=ru) keeps the original Russian replies.
import baseTest from 'node:test';
import { existsSync } from 'node:fs';
const test = (...a) => (existsSync(new URL('../../src/locales/ru/', import.meta.url)) ? baseTest(...a) : baseTest.skip(...a));
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const bot = fileURLToPath(new URL('../../src/bot/bot.mjs', import.meta.url));

test('invited worker cannot start owner Vast GPU', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-vast-deny-'));
  fs.mkdirSync(path.join(home, 'projects'));
  const data = path.join(home, '.local', 'share', 'agy-bot');
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'state.json'), JSON.stringify({ onboarding: { step: 'done' } }));
  const child = spawn(process.execPath, [bot], {
    cwd: home,
    env: { ORBIT_LANG: 'ru', HOME: home, PATH: process.env.PATH, AGY_WORKER_MODE: '1', OWNER_ID: '123',
      PROJECTS_DIR: path.join(home, 'projects') },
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
  child.stderr.on('data', (bytes) => { stderr += bytes; });
  const reply = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('No reply: ' + stderr)), 5000);
    child.on('message', (message) => {
      if (message.type === 'request' && message.method === 'sendMessage') {
        clearTimeout(timer);
        resolve(message);
      }
    });
  });
  child.send({ type: 'update', update: { message: { chat: { id: 123, type: 'private' },
    from: { id: 123 }, text: '/vast coder', message_id: 1 } } });
  const request = await reply;
  assert.match(request.payload.text, /только.*администратор|администратор.*только/i);
  child.send({ type: 'response', id: request.id, result: { ok: true, result: { message_id: 2 } } });
});
