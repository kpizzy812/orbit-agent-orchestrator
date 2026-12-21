// Private: the Russian locale (ORBIT_LANG=ru) keeps the original Russian behaviour of the orchestra and voice code.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';

const skip = !fs.existsSync(new URL('../../src/locales/ru', import.meta.url));
const run = (code) => {
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    cwd: new URL('../../', import.meta.url).pathname, env: { ...process.env, ORBIT_LANG: 'ru' }, encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
};

test('Russian summary distinguishes prelaunch real deposits from unavailable data', { skip }, () => {
  const { stand, offline } = run(`
    import { metricsContext } from './src/orchestra/metrics-view.mjs';
    const options = { allowsProject: () => true, includeToolHelp: false };
    const snapshot = { asOf: '2026-01-21T12:00:00.000Z', projects: [
      { slug: 'example', phase: 'prelaunch', currency: 'USDT', deposits: 0, depositAmount: '0.000000000000' },
    ] };
    console.log(JSON.stringify({
      stand: metricsContext({ status: 'fresh', snapshot }, options),
      offline: metricsContext({ status: 'unavailable' }, options),
    }));`);
  assert.match(stand, /проект не запущен, реальных депозитов: 0/);
  assert.match(offline, /недоступны/);
  assert.doesNotMatch(offline, /реальных депозитов: 0/);
});

test('Russian voice approval grammar and replies', { skip }, () => {
  const out = run(`
    import { parseVote } from './src/voice/voice-approval.mjs';
    const votes = ['4821', 'да, 4821', 'подтверждаю код 48-21!', 'код четыре восемь два один', 'сорок восемь двадцать один'].map(parseVote);
    const rejects = ['отмена 4821', 'отклони код 48 21'].map(parseVote);
    const none = ['не подтверждаю 4821', 'не надо 4821', 'да 4821 отмена', 'нет 4821'].map(parseVote);
    console.log(JSON.stringify({ votes, rejects, none }));`);
  for (const v of out.votes) assert.deepEqual(v, { digits: '4821', approve: true });
  for (const v of out.rejects) assert.deepEqual(v, { digits: '4821', approve: false });
  for (const v of out.none) assert.equal(v, null);
});

test('Russian catalog drives replies, the soul header, memory and the hosted texts', { skip }, () => {
  const out = run(`
    import { createSoul } from './src/orchestra/soul.mjs';
    import { actionReply, voiceStyle } from './src/voice/voice-brain.mjs';
    import { isBackchannel } from './src/voice/voice-rtc.mjs';
    import { createMemory } from './src/orchestra/memory-core.mjs';
    import { ago } from './src/hosted/hosted-bridge.mjs';
    import { mkdtempSync } from 'node:fs';
    import { tmpdir } from 'node:os';
    import { join } from 'node:path';
    const m = createMemory(mkdtempSync(join(tmpdir(), 'mem-')));
    console.log(JSON.stringify({
      soul: createSoul({ env: { ORBIT_LANG: 'ru' }, defaultPath: null }).context({ mode: 'chill' }),
      reply: actionReply({ action: 'schedule' }, {}),
      style: voiceStyle().slice(0, 30),
      backchannel: [isBackchannel('угу'), isBackchannel('ага да')],
      page: m.command('p', 'list'),
      accepted: m.command('p', 'approve all'),
      ago: ago(3000),
    }));`);
  assert.match(out.soul, /только стиль/);
  assert.match(out.soul, /Чилл/);
  assert.equal(out.reply, 'Проверка запланирована.');
  assert.match(out.style, /голосовой помощник Orbit/);
  assert.deepEqual(out.backchannel, [true, true]);
  assert.equal(out.page, 'Нет записей.');
  assert.equal(out.accepted, 'Принято: 0');
  assert.equal(out.ago, '3 с назад');
});

test('Russian orchestrator limit notice renders queue confirmation, reason, reset and provider button', { skip }, () => {
  const out = run(`
    import { mkdtempSync, rmSync } from 'node:fs';
    import { tmpdir } from 'node:os';
    import { join } from 'node:path';
    import { connectOrchestra } from './src/orchestra/orchestra-bot.mjs';
    const dir = mkdtempSync(join(tmpdir(), 'orch-ru-'));
    const state = { onboarding: { step: 'done' }, contexts: {}, jobs: {}, history: {} };
    const sent = [];
    const agents = [
      { id: 'claude', name: 'Claude Code', shortName: 'Claude', resolvedBin: '/bin/claude' },
      { id: 'codex', name: 'Codex CLI', shortName: 'Codex', resolvedBin: '/bin/codex' },
    ];
    let failSave = false;
    const api = connectOrchestra({
      state, dir, owner: 42, save() { if (failSave) throw new Error('ENOSPC /secret/path'); },
      getCtx: (c, t) => state.contexts[c + ':' + t] || { chatId: 42, threadId: 0, projectKey: 'app', agentId: 'claude' },
      getJobKey: c => 't:' + c.threadId, getProjectDir: p => '/p/' + p,
      registry: { list: () => agents, getExact: id => agents.find(a => a.id === id) || null },
      trusted: false, listProjects: () => ['app'], activeJobs: new Map(),
      enqueueTask: () => ({ queued: false }), stopJob: () => true,
      createProjectTopic: async (chatId, k, title, o) => (state.contexts[chatId + ':11'] = { chatId, threadId: 11, isTopic: true, projectKey: k, agentId: o.agentId }),
      topicDeepLink: () => 'link',
      tgSend: async (chatId, threadId, text, opts) => { sent.push({ text, ...opts }); return { message_id: sent.length }; },
      formatReset: () => '16:20 (МСК)',
      log() {},
    });
    await api.command({ chatId: -100, threadId: 1, projectKey: 'app', agentId: 'claude' }, '/orchestrator', 'on', true);
    const ctx = state.contexts['-100:11'];
    await api.notifyLimit(ctx, { agentId: 'claude', limitKind: 'five_hour', until: 1234567890000, episodeAt: 1, actor: 42 });
    const notice = sent.at(-1);
    await api.callback(ctx, 'orch:agents', () => {}, 42, 1);
    const picker = sent.at(-1);
    const codexBtn = picker.reply_markup.inline_keyboard.flat().find(b => b.text === 'codex');
    failSave = true;
    let errView = null;
    await api.callback(ctx, codexBtn.callback_data, p => { errView = p; }, 42, 2);
    api.close();
    rmSync(dir, { recursive: true, force: true });
    console.log(JSON.stringify({
      text: notice.text,
      button: notice.reply_markup?.inline_keyboard?.[0]?.[0]?.text || null,
      picker: picker.text,
      errText: errView?.text || null,
    }));`);
  assert.match(out.text, /Сообщение в очереди \(5-часовой лимит Claude; сброс: 16:20 \(МСК\)\)/);
  assert.match(out.text, /Провайдер сам не меняется/);
  assert.equal(out.button, '🤖 Выбрать другого провайдера');
  assert.match(out.picker, /ожидающие сообщения сохраняются в очереди при совместимой смене/);
  assert.match(out.picker, /ограничений приватности/);
  assert.match(out.errText, /Не удалось переключить лидера и сохранить состояние/);
  assert.doesNotMatch(out.errText, /ENOSPC|\/secret/);
});
