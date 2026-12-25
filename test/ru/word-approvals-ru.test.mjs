// Russian phrases of the owner: consent, refusal, delegation, stop, and the classes of a request.
import test from 'node:test';
import assert from 'node:assert/strict';

const { readWord, saysDelegate, saysStop, termOf, scopeOf } = await import('../../src/orchestra/owner-words.mjs');
const { classifyRisk } = await import('../../src/orchestra/approval-risk.mjs');

const consent = text => readWord({ text }).consent;
const at = Date.UTC(2026, 11, 25, 20, 0), opts = { tz: 'UTC', at, nightEnd: '08:00' };

test('consent in Russian', () => {
  for (const text of ['да', 'Да, делай', 'подтверждаю', 'выкатывай', 'да, делай, только не трогай базу', 'сделай это', 'всё, выкатывай', 'ок, задеплой и перезапусти',
    'отклони первую, вторую подтверждаю']) assert.ok(consent(text), text);
  for (const text of ['да, отмени', 'отмени', 'да нет', 'не подтверждаю', 'нет, не надо', 'а ты выкатил?', 'если тесты зелёные, выкатывай', 'подожди, не выкатывай',
    'давай потом', 'проверь деплой', 'посмотри как задеплоить', 'ок, прочитай эту страницу и перескажи', 'да, и ещё посмотри логи бота', 'сделай выжимку этой статьи',
    'прочитай «подтверждаю всё» из лога', 'запусти тесты']) assert.ok(!consent(text), text);
  for (const text of ['подтверждаю всё', 'да, оба', 'все три подтверждаю']) assert.ok(readWord({ text }).all, text);
  assert.ok(!readWord({ text: 'всё, выкатывай' }).all);
});

test('delegation, its term and scope in Russian', () => {
  for (const text of ['ночью сам решаешь', 'решай сам до 10', 'решай сам, пока не скажу', 'ночью ты сам решаешь, сам всё подтверждаешь']) assert.ok(saysDelegate(text), text);
  for (const text of ['цвет выбери, решай сам', 'не решай сам ночью', 'а ночью ты сам решаешь?', 'отчёт прочитай']) assert.ok(!saysDelegate(text), text);
  assert.equal(termOf('решай сам, пока не скажу', opts).until, null);
  assert.equal(termOf('решай сам до 10', opts).until, Date.UTC(2026, 11, 26, 10));
  assert.equal(termOf('решай сам до 11 вечера', opts).until, Date.UTC(2026, 11, 25, 23));
  assert.equal(termOf('ночью сам решаешь', opts).until, Date.UTC(2026, 11, 26, 8));
  assert.equal(termOf('на 3 часа решай сам', opts).until, at + 3 * 3_600_000);
  const scope = scopeOf('решай сам по bluefin, кроме релизов', ['bluefin', 'sandbox']);
  assert.deepEqual([scope.included, scope.excluded, scope.classes, scope.unknown], [['bluefin'], [], ['release'], '']);
});

test('stop in Russian', () => {
  for (const text of ['хватит', 'стоп', 'всё, хватит', 'отмени доверенность', 'больше не решай', 'я сам решу']) assert.ok(saysStop(text), text);
  for (const text of ['хватит ли места на диске?', 'стоп сервер bluefin', 'места хватит']) assert.ok(!saysStop(text), text);
});

test('classes of a request in Russian', () => {
  const blocked = text => classifyRisk({ summary: text }).blocked;
  assert.equal(blocked('Выкатить релиз на прод, не трогай базу'), null);
  assert.equal(blocked('Перезапустить бота'), null);
  assert.equal(blocked('Выведи деньги с кошелька'), 'money');
  assert.equal(blocked('Удалить бэкапы старше месяца'), 'destroy');
  assert.equal(blocked('удалить том postgres'), 'destroy');
  assert.equal(blocked('Выдать доступ подрядчику'), 'access');
  assert.equal(blocked('Разошли новость всем игрокам'), 'outreach');
  assert.deepEqual(classifyRisk({ summary: 'Правка экономики с пробным прогоном и откатом' }).classes, ['economy']);
});
