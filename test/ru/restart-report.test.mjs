// Private: original Russian-locale checks (ORBIT_LANG=ru).
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';

process.env.ORBIT_LANG = 'ru';
const skip = !existsSync(new URL('../../src/locales/ru', import.meta.url));
const { recordBoot, recordOutcome, recordResume, restartReport, safeProject } = await import('../../src/bot/restart-report.mjs');

const T0 = new Date(2026, 11, 13, 3, 0).getTime();
const task = (id, chatId, extra = {}) => ({ id, chatId, threadId: 0, projectKey: '/srv/clients/acme/my-app', prompt: 'СЕКРЕТНЫЙ ТЕКСТ', ...extra });

test('no history gives a calm empty message', { skip }, () => {
  assert.match(restartReport(undefined, {}), /записей нет/);
});

test('interrupted, resumed and queued tasks show safe name and times, never content', { skip }, () => {
  const jobs = { a: { active: task(1, 10), queued: [task(2, 10)] } };
  const log = recordBoot(undefined, jobs, T0);
  recordResume(log, jobs.a.active, 'conversation', T0 + 60000);
  const text = restartReport(log, jobs, { now: T0 + 120000 });
  assert.match(text, /my-app — возобновлена, выполняется · прервана 03:00, старт 03:01/);
  assert.match(text, /my-app — ждёт очереди · с 03:00/);
  assert.doesNotMatch(text, /СЕКРЕТНЫЙ|\/srv/);
});

test('two consecutive restarts do not duplicate entries', { skip }, () => {
  const jobs = { a: { active: task(1, 10), queued: [task(2, 10)] } };
  let log = recordBoot(undefined, jobs, T0);
  recordResume(log, jobs.a.active, 'conversation', T0 + 1000);
  log = recordBoot(log, jobs, T0 + 5000);
  assert.equal(Object.keys(log.entries).length, 2);
  const text = restartReport(log, jobs, { now: T0 + 6000 });
  assert.equal(text.split('\n').filter((l) => l.includes('my-app')).length, 2);
  assert.match(text, /прервана 2 раза подряд/);
  assert.match(text, /ещё не возобновилась/);
});

test('interrupted task that vanished is reported as not resumed', { skip }, () => {
  const log = recordBoot(undefined, { a: { active: task(1, 10) } }, T0);
  assert.match(restartReport(log, {}, { now: T0 }), /не возобновилась/);
});

test('client isolation: chat scope hides other chats and watches count is passed through', { skip }, () => {
  const jobs = { a: { active: task(1, 10) }, b: { active: task(2, 20, { projectKey: 'other' }) } };
  const log = recordBoot(undefined, jobs, T0);
  const mine = restartReport(log, jobs, { chatId: 10, watches: 1, now: T0 });
  assert.match(mine, /my-app/);
  assert.doesNotMatch(mine, /other/);
  assert.match(mine, /Ожидают внешнего события: 1/);
  assert.match(restartReport(log, jobs, { chatId: 99, now: T0 }), /записей нет/);
});

test('safeProject strips paths and markup; log is pruned', { skip }, () => {
  assert.equal(safeProject('a/b/<b>x'), 'bx');
  assert.equal(safeProject(null), 'проект');
  let log;
  for (let i = 1; i <= 60; i++) log = recordBoot(log, { k: { active: task(i, 1) } }, T0 + i);
  assert.ok(Object.keys(log.entries).length <= 50);
});

test('finished outcome is shown separately; unknown stays neutral without a green check', { skip }, () => {
  const mk = (outcome) => {
    const jobs = { a: { active: task(1, 10) } };
    const log = recordBoot(undefined, jobs, T0);
    recordResume(log, jobs.a.active, 'conversation', T0 + 1000);
    if (outcome) recordOutcome(log, jobs.a.active, outcome, T0 + 2000);
    return restartReport(log, {}, { now: T0 + 3000 });
  };
  assert.match(mk('success'), /✅.*завершена успешно.*конец 03:00/);
  assert.match(mk('stopped'), /⏹.*остановлена/);
  assert.match(mk('failed'), /❌.*ошибкой/);
  const unknown = mk(null);
  assert.match(unknown, /➖.*итог не подтверждён/);
  assert.doesNotMatch(unknown, /✅|❌|⏹/);
  assert.doesNotMatch(mk('weird'), /✅|❌|⏹/);
});
