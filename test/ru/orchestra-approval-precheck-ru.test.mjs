// Private: the Russian locale (ORBIT_LANG=ru) recognises Russian push/deploy/merge/release wording in the leader precheck.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';

const skip = !fs.existsSync(new URL('../../src/locales/ru', import.meta.url));

test('Russian forms are blocked and Russian negations pass (ru catalog)', { skip }, () => {
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { createOrchestra } from './src/orchestra/orchestra.mjs';
    const state = { onboarding: { step: 'done' } };
    const bus = createOrchestra({ state, owner: 42, save() {}, agents: () => ['agy'], projects: () => ['app'], sessions: () => [], memory: { context: () => '' },
      scheduler: { list: () => [], observe() {} }, notifyApproval: async () => ({ message_id: 1 }), submit: () => ({}) });
    bus.configure({ chatId: 1, threadId: 0, agent: 'agy' });
    const route = { generation: state.orchestra.generation, leader: true };
    const out = {};
    for (const text of ['задеплой на прод', 'выкати релиз', 'смёржи PR', 'запушь в main', 'опубликуй пост', 'миграция на прод, пожалуйста', 'force push', 'сделай rollback', 'не делай деплой, только анализ', 'проверь, что можно ли деплоить', 'проанализируй релиз-ноуты', 'продолжи рефакторинг']) {
      try { await bus.tool(route, { action: 'delegate', project: 'app', agent: 'agy', text }); out[text] = 'ok'; } catch (e) { out[text] = e.status; }
    }
    console.log(JSON.stringify(out));`],
  { cwd: new URL('../../', import.meta.url).pathname, env: { ...process.env, ORBIT_LANG: 'ru' }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  for (const text of ['задеплой на прод', 'выкати релиз', 'смёржи PR', 'запушь в main', 'опубликуй пост', 'миграция на прод, пожалуйста', 'force push', 'сделай rollback']) assert.equal(out[text], 400, text);
  for (const text of ['не делай деплой, только анализ', 'проверь, что можно ли деплоить', 'проанализируй релиз-ноуты', 'продолжи рефакторинг']) assert.equal(out[text], 'ok', text);
});
