// Private: Russian behaviour of quota-pause (ORBIT_LANG=ru).
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';

process.env.ORBIT_LANG = 'ru';
const skip = !existsSync(new URL('../../src/locales/ru', import.meta.url));
const { CONTINUE_PROMPT, detectQuota, quotaAutoMessage, quotaMessage, recordQuotaPause } = await import('../../src/bot/quota-pause.mjs');
const { holdEntry, summaryText } = await import('../../src/bot/limit-queue.mjs');

test('ru: reset hint and messages are Russian', { skip }, () => {
  assert.equal(detectQuota(1, 'Error: usage limit reached. Your limit resets at 3pm UTC', '', Date.UTC(2026, 11, 13, 12)).resetHint, 'через 3ч (до 13.12 15:00 UTC)');
  const p = recordQuotaPause({}, { id: 1, chatId: 10, threadId: 0, jobKey: 'j', projectKey: '/srv/x/my-app', agentId: 'claude' }, { convId: 'c', project: 'my-app' });
  assert.match(quotaMessage(p), /Автоповтора и смены провайдера нет/);
  assert.match(CONTINUE_PROMPT, /не повторяй уже сделанное/);
  assert.match(CONTINUE_PROMPT, /запроси подтверждение заново/);
  const reset = Date.UTC(2026, 11, 17, 21, 40);
  const now = Date.UTC(2026, 11, 17, 18, 0);
  const withUntil = recordQuotaPause({}, { id: 2, chatId: 10, threadId: 0, jobKey: 'j2', projectKey: '/srv/x/my-app', agentId: 'claude' }, { convId: 'c', project: 'my-app', until: reset, now });
  withUntil.autoAt = reset + 60_000;
  assert.match(quotaMessage(withUntil, 'UTC+3'), /Сброс: 18\.12 00:40 UTC\+3\./);
  assert.match(quotaAutoMessage(withUntil, 'UTC+3'), /поставлено на 18\.12 00:41 UTC\+3\./);
  const st = {};
  holdEntry(st, { id: 1, jobKey: 'j1', chatId: 1, threadId: 0, projectKey: 'app', agentId: 'claude', prompt: 'x' }, { convId: 'c1', until: reset, limitKind: 'five_hour', project: 'app', now });
  assert.match(summaryText(st, 'UTC+3', now), /Лимит Claude \(5-часов[^)]*\) до 18\.12 00:40 UTC\+3, на паузе задач: 1/);
  assert.match(summaryText({ limitQueue: { entries: { j1: { id: 'j1', status: 'waiting', limitKind: 'five_hour', until: null } } } }, 'UTC+3', now), /срок сброса неизвестен/);
});
