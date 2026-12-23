// Private: the inbox reads the same in Russian, including Russian questions.
import test from 'node:test';
import assert from 'node:assert/strict';
import { withLocale } from '../../src/i18n.mjs';
import { closingQuestion, createInbox } from '../../src/bot/inbox.mjs';

test('the inbox screen is Russian for a Russian owner', () => {
  const forced = process.env.ORBIT_LANG;
  delete process.env.ORBIT_LANG;
  try {
    assert.equal(closingQuestion('Готово.\n\nВыкатывать сейчас?'), 'Выкатывать сейчас?');
    const box = createInbox({ state: {}, owner: 1, now: () => 1e9 });
    box.record({ jobKey: 'k', projectKey: 'app', agentId: 'claude', chatId: 1, title: 'Задача', text: 'Выкатывать сейчас?' });
    const text = withLocale('ru', () => box.render(1).text);
    assert.match(text, /Входящие/);
    assert.match(text, /Ждут тебя: 1/);
    assert.match(text, /сейчас/);
    assert.doesNotMatch(text.replace(/app|<[^>]+>/g, ''), /[A-Za-z]{3,}/);
  } finally { if (forced !== undefined) process.env.ORBIT_LANG = forced; }
});
