// Private: original Russian-locale checks (ORBIT_LANG=ru).
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';

process.env.ORBIT_LANG = 'ru';
const skip = !existsSync(new URL('../../src/locales/ru', import.meta.url));
const { forwardSender, isForwarded, buildBatchPrompt } = await import('../../src/bot/forward-batch.mjs');

test('forwardSender handles modern and legacy forward metadata', { skip }, () => {
  assert.equal(forwardSender({ forward_origin: { type: 'user', sender_user: { first_name: 'Example', last_name: 'K' } } }), 'Example K');
  assert.equal(forwardSender({ forward_origin: { type: 'hidden_user', sender_user_name: 'Автор' } }), 'Автор');
  assert.equal(forwardSender({ forward_origin: { type: 'channel', chat: { title: 'News' } } }), 'News');
  assert.equal(forwardSender({ forward_sender_name: 'Old' }), 'Old');
  assert.equal(forwardSender({ forward_date: 1 }), 'неизвестного отправителя');
});

test('isForwarded detects forwards only', { skip }, () => {
  assert.equal(isForwarded({ forward_origin: { type: 'user' } }), true);
  assert.equal(isForwarded({ text: 'hi' }), false);
});

test('buildBatchPrompt merges forwards into one prompt and separates the user instruction', { skip }, () => {
  const r = buildBatchPrompt([
    { forwarded: true, sender: 'Example', text: 'a [фото: /tmp/1.jpg]' },
    { forwarded: true, sender: 'Автор', text: 'ошибка demo' },
    { forwarded: false, text: 'Что тут происходит?' },
  ]);
  assert.equal(r.count, 2);
  assert.match(r.prompt, /\[1\] Переслано от Example/);
  assert.match(r.prompt, /\[2\] Переслано от Автор/);
  assert.match(r.prompt, /Запрос пользователя к этой пачке:\nЧто тут происходит\?/);
  assert.match(buildBatchPrompt([{ forwarded: true, sender: 'X', text: '' }]).prompt, /кратко ответь/);
});
