// Private: Russian behaviour of quota-pause (ORBIT_LANG=ru).
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';

process.env.ORBIT_LANG = 'ru';
const skip = !existsSync(new URL('../../src/locales/ru', import.meta.url));
const { CONTINUE_PROMPT, detectQuota, quotaMessage, recordQuotaPause } = await import('../../src/bot/quota-pause.mjs');

test('ru: reset hint and messages are Russian', { skip }, () => {
  assert.equal(detectQuota(1, 'Error: usage limit reached. Your limit resets at 3pm UTC', '', Date.UTC(2026, 11, 13, 12)).resetHint, 'через 3ч (до 13.12 15:00 UTC)');
  const p = recordQuotaPause({}, { id: 1, chatId: 10, threadId: 0, jobKey: 'j', projectKey: '/srv/x/my-app', agentId: 'claude' }, { convId: 'c', project: 'my-app' });
  assert.match(quotaMessage(p), /Автоповтора и смены провайдера нет/);
  assert.match(CONTINUE_PROMPT, /не повторяй уже сделанное/);
  assert.match(CONTINUE_PROMPT, /запроси подтверждение заново/);
});
