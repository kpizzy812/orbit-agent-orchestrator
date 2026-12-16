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
