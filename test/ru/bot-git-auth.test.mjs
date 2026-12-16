// Private: the Russian locale of the bot (ORBIT_LANG=ru) keeps the original Russian replies.
import baseTest from 'node:test';
import { existsSync } from 'node:fs';
const test = (...a) => (existsSync(new URL('../../src/locales/ru/', import.meta.url)) ? baseTest(...a) : baseTest.skip(...a));
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const botPath = fileURLToPath(new URL('../../src/bot/bot.mjs', import.meta.url));

async function exerciseGitAuth(t, adminMode) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-gh-auth-test-'));
  const projects = path.join(home, 'projects');
  const data = adminMode ? path.join(home, 'admin-data') : path.join(home, '.local/share/agy-bot');
  const fakeGh = path.join(home, 'fake-gh');
  fs.mkdirSync(projects);
  fs.mkdirSync(data, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(data, 'state.json'), JSON.stringify({ currentProject: '_root', currentAgent: 'claude', onboarding: { step: 'done' } }));
  if (adminMode) fs.writeFileSync(path.join(home, '.env'), 'DEFAULT_AGENT=claude\n');
  fs.writeFileSync(fakeGh, '#!/bin/sh\ncase "$1 $2" in\n  "auth login") printf "First copy your one-time code: ABCD-1234\\nPress Enter to open https://github.com/login/device in your browser...\\n"; read -r line; if test -f "$HOME/gh-wait-login"; then printf "%s" "$$" > "$HOME/gh-login-pid"; sleep 30; fi; touch "$HOME/gh-logged-in";;\n  "auth status") test -f "$HOME/gh-logged-in";;\n  "auth setup-git") touch "$HOME/gh-git-helper";;\n  "api --paginate") printf "alice/sample-app\\nteam/another-repo\\n";;\n  "repo clone") mkdir "$4"; touch "$4/cloned";;\nesac\n', { mode: 0o755 });
  const child = spawn(process.execPath, [botPath], {
    cwd: home,
    env: { ORBIT_LANG: 'ru', HOME: home, PATH: process.env.PATH, OWNER_ID: '123', PROJECTS_DIR: projects,
      AGY_WORKER_MODE: '1', GH_BIN: fakeGh, DEFAULT_AGENT: 'claude',
      ...(adminMode ? { AGY_ADMIN_MODE: '1', AGY_ADMIN_ENV_FILE: path.join(home, '.env'), AGY_BOT_DATA_DIR: data } : {}) },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const done = new Promise((resolve) => child.once('exit', resolve));
      child.kill();
      await done;
    }
    fs.rmSync(home, { recursive: true, force: true });
  });
  let stderr = '';
  const messages = [];
  child.stderr.on('data', (buf) => { stderr += buf; });
  child.on('message', (request) => {
    if (request.type !== 'request') return;
    messages.push(request);
    child.send({ type: 'response', id: request.id, result: { ok: true, result: { message_id: 100 } } });
  });
  const waitFor = (condition) => new Promise((resolve, reject) => {
    const deadline = Date.now() + 8000;
    const tick = () => {
      if (condition()) { resolve(); return; }
      if (Date.now() >= deadline || child.exitCode !== null) {
        reject(new Error(`Timed out waiting for GitHub flow: ${stderr} ${JSON.stringify(messages.map((request) => [request.method, request.payload?.text]))} ${fs.readFileSync(path.join(data, 'state.json'), 'utf8')}`));
        return;
      }
      setTimeout(tick, 20);
    };
    tick();
  });
  const chat = { id: 123, type: 'private' };
  child.send({ type: 'update', update: { callback_query: {
    id: 'new-project', from: { id: 123 }, data: 'new_project', message: { chat, message_id: 100 },
  } } });
  await waitFor(() => messages.some((request) => request.payload?.text?.includes('GitHub пока не подключён')));
  const connect = messages.find((request) => request.payload?.text?.includes('GitHub пока не подключён'));
  assert.ok(connect.payload.reply_markup.inline_keyboard.some((row) => row.some((button) => button.callback_data === 'git:login')));
  child.send({ type: 'update', update: { message: { chat, from: { id: 123 }, text: '/git', message_id: 1 } } });
  await waitFor(() => messages.some((request) => request.payload?.text?.includes('GitHub для твоего серверного аккаунта')));
  const first = messages.find((request) => request.payload?.text?.includes('GitHub для твоего серверного аккаунта'));
  assert.equal(first.payload.reply_markup.inline_keyboard[0][0].callback_data, 'git:login');
  child.send({ type: 'update', update: { callback_query: {
    id: 'login-1', from: { id: 123 }, data: 'git:login', message: { chat, message_id: 100 },
  } } });
  await waitFor(() => messages.some((request) => request.payload?.text?.includes('ABCD-1234')));
  const code = messages.find((request) => request.payload?.text?.includes('ABCD-1234'));
  assert.equal(code.payload.chat_id, 123);
  assert.match(code.payload.text, /https:\/\/github\.com\/login\/device/);
  await waitFor(() => fs.existsSync(path.join(home, 'gh-git-helper')) &&
    messages.some((request) => request.payload?.text?.includes('Выбери репозиторий GitHub')));
  assert.equal(fs.existsSync(path.join(home, 'gh-logged-in')), true);
  await waitFor(() => messages.some((request) => request.payload?.text?.includes('Выбери репозиторий GitHub')));
  const picker = messages.find((request) => request.payload?.text?.includes('Выбери репозиторий GitHub'));
  const cloneAction = picker.payload.reply_markup.inline_keyboard[0][0].callback_data;
  assert.match(cloneAction, /^project_repo:[a-f0-9]{8}:0$/);
  child.send({ type: 'update', update: { callback_query: {
    id: 'clone-1', from: { id: 123 }, data: cloneAction, message: { chat, message_id: 100 },
  } } });
  await waitFor(() => fs.existsSync(path.join(projects, 'sample-app', 'cloned')));
  await waitFor(() => messages.some((request) => request.payload?.text?.includes('переключил на проект')));
  await waitFor(() => JSON.parse(fs.readFileSync(path.join(data, 'state.json'), 'utf8')).currentProject === 'sample-app');
  const before = messages.length;
  child.send({ type: 'update', update: { callback_query: {
    id: 'new-empty', from: { id: 123 }, data: 'new_project', message: { chat, message_id: 100 },
  } } });
  await waitFor(() => messages.slice(before).some((request) => request.payload?.text?.includes('Выбери репозиторий GitHub')));
  child.send({ type: 'update', update: { callback_query: {
    id: 'empty-1', from: { id: 123 }, data: 'project_empty', message: { chat, message_id: 100 },
  } } });
  await waitFor(() => messages.some((request) => request.payload?.text?.includes('Введи имя папки нового проекта')));
  child.send({ type: 'update', update: { message: { chat, from: { id: 123 }, text: 'empty-app', message_id: 2 } } });
  await waitFor(() => fs.existsSync(path.join(projects, 'empty-app')));
  fs.writeFileSync(path.join(home, 'gh-wait-login'), '');
  child.send({ type: 'update', update: { callback_query: {
    id: 'login-2', from: { id: 123 }, data: 'git:login', message: { chat, message_id: 100 },
  } } });
  await waitFor(() => fs.existsSync(path.join(home, 'gh-login-pid')));
  const pid = Number(fs.readFileSync(path.join(home, 'gh-login-pid'), 'utf8'));
  child.send({ type: 'update', update: { callback_query: {
    id: 'cancel-2', from: { id: 123 }, data: 'git:cancel', message: { chat, message_id: 100 },
  } } });
  await waitFor(() => messages.some((request) => request.payload?.text === 'Вход отменён'));
  await waitFor(() => {
    try { process.kill(pid, 0); return false; }
    catch (error) { if (error.code === 'ESRCH') return true; throw error; }
  });
}

test('invited worker creates projects through GitHub login and repository picker', async (t) => exerciseGitAuth(t, false));
test('admin worker creates projects through GitHub login and repository picker', { skip: process.getuid?.() !== 0 }, async (t) => exerciseGitAuth(t, true));
