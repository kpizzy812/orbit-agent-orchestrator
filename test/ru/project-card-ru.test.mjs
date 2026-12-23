// Private: Russian owner phrases come from the locale catalog (src/locales/ru/project-card.mjs) and are detected
// whatever ORBIT_LANG is, because the owner may write in Russian while the interface is English.
import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyRuling, sameSubject } from '../../src/orchestra/owner-rulings.mjs';

test('Russian owner decisions are detected by kind', () => {
  const cases = {
    'не трогать': 'keep', 'Не трогай это, работает': 'keep', 'оставь как есть': 'keep', 'пусть остаётся как есть': 'keep',
    'чушь': 'reject', 'нет, бред': 'reject', 'забудь про это': 'reject', 'не надо': 'reject', 'отбой': 'reject',
    'решено': 'approve', 'ок, договорились': 'approve', 'делаем так': 'approve', 'так и делаем': 'approve', 'берём второй вариант': 'approve',
    'не переспрашивай про кэш': 'rule', 'больше не предлагай тёмную тему': 'rule', 'никогда не используй стейджинг': 'rule', 'впредь сначала тесты': 'rule',
  };
  for (const [text, kind] of Object.entries(cases)) assert.equal(classifyRuling(text)?.kind, kind, text);
});

test('Russian questions, hedges and task briefs are not decisions', () => {
  for (const text of ['не трогать?', 'может быть оставить как есть', 'ещё не решено', 'не уверен, делаем так или нет',
    'добавь кнопку и не трогай шапку', 'берём данные из API и строим график', 'а что если не трогать']) {
    assert.equal(classifyRuling(text), null, text);
  }
});

test('Russian subjects are compared on stems', () => {
  assert.equal(sameSubject({ subject: 'Переписать модуль оплаты?' }, { subject: 'Переписываем модуль оплаты на новый API?' }), true);
  assert.equal(sameSubject({ subject: 'Переписать модуль оплаты?' }, { subject: 'Добавить тёмную тему?' }), false);
});
