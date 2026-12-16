// Private: setup and doctor in Russian (ORBIT_LANG=ru), plus the ORBIT_LANG written into the new .env.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';

process.env.ORBIT_LANG = 'ru';
const skip = !fs.existsSync(new URL('../../src/locales/ru', import.meta.url));
const { createAgentRegistry } = await import('../../src/agents/agents.mjs');
const { loadEnv } = await import('../../src/config.mjs');
const { setup } = await import('../../scripts/setup.mjs');
const { doctor, root } = await import('../../scripts/doctor.mjs');

const token = '123456:' + 'x'.repeat(35);
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { BOT_TOKEN: token, OWNER_ID: '123', PROJECTS_DIR: dir, DEFAULT_AGENT: 'codex',
    CODEX_BIN: process.execPath, CLAUDE_BIN: process.execPath, AGY_BIN: process.execPath };
  return { dir, file: path.join(dir, '.env'), env, registry: createAgentRegistry(env, dir) };
}

function telegram(url) {
  return Response.json({ ok: true, result: url.endsWith('getMe') ? { is_bot: true } : { url: '' } });
}

test('setup and doctor speak Russian with ORBIT_LANG=ru and persist it into .env', { skip }, async t => {
  const { dir, file, registry, env } = fixture(t);
  const out = [];
  const answers = [token, '123', dir, 'codex', 'cli', 'off'];
  await setup({ dir, registry, lang: 'ru', log: line => out.push(line), ask: async label => { out.push(label); return answers.shift(); } });
  assert.equal(loadEnv(file).ORBIT_LANG, 'ru');
  await doctor({ ...env, ORBIT_LANG: 'ru', BOT_TOKEN: '' }, { log: line => out.push(line), request: telegram, auth: () => true });
  const ru = out.join('\n');
  assert.match(ru, /Токен бота от @BotFather/);
  assert.match(ru, /Создан \.env/);
  assert.match(ru, /BOT_TOKEN: нужен токен/);
  assert.match(ru, /Node\.js с node:sqlite/);
});

test('CLI setup follows ORBIT_LANG=ru from the environment', { skip }, t => {
  const { dir } = fixture(t);
  fs.mkdirSync(path.join(dir, 'scripts'));
  for (const name of ['package.json', 'scripts/setup.mjs', 'scripts/doctor.mjs']) fs.copyFileSync(path.join(root, name), path.join(dir, name));
  fs.cpSync(path.join(root, 'src'), path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.env'), '');
  const result = spawnSync(process.execPath, [path.join(dir, 'scripts', 'setup.mjs')], { env: { HOME: dir, PATH: process.env.PATH, ORBIT_LANG: 'ru' }, input: '', encoding: 'utf8', timeout: 6000 });
  assert.match(result.stdout, /уже есть/);
});
