// Private: Russian card text exercises the Russian stemmer hook (src/locales/ru/memory-text.mjs); it works whatever ORBIT_LANG is.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMemory } from '../../src/orchestra/memory-core.mjs';

process.env.ORBIT_LANG = 'en'; // the replies checked here are the English ones; only the card text is Russian

function fixture(t, options) {
  const dir = mkdtempSync(join(tmpdir(), 'memory-recall-'));
  const m = createMemory(dir, options);
  t.after(() => { m.close(); rmSync(dir, { recursive: true, force: true }); });
  return { m, cmd: text => m.command('A', text), recall: text => m.tool('A', { action: 'recall', text }).items };
}

const CARDS = [
  'knowledge Деплой на прод только после согласования владельца и полного бэкапа',
  'lesson Сборка CI на холодном кеше занимает вдвое дольше: замерять без кеша',
  'preference Стиль общения с владельцем: просто и неформально, без простыней текста',
  'recommendation Локальные коммиты делать в рабочую ветку регулярно, пуш и мёрж только с согласия',
  'lesson Лимиты подписок агентов сбрасываются раз в неделю: сначала проверить лимиты, потом искать баги',
  'knowledge Маркетинг: аутрич по базе блогеров, офферы выносить на решение владельца',
  'decision Публичный репозиторий публикуется одним orphan-коммитом без истории',
  'knowledge Telegram topics are deleted via the Bot API; check the topic with editForumTopic',
];

test('five unrelated requests pull different relevant cards; a request with no match pulls nothing', t => {
  const { cmd, recall } = fixture(t);
  for (const card of CARDS) cmd(card);
  const asks = [
    ['Как делать деплой на прод и нужен ли бэкап', /Деплой на прод/],
    ['Почему холодная сборка CI такая медленная', /Сборка CI/],
    ['Как общаться с владельцем, какой тон', /Стиль общения/],
    ['Проверь лимиты подписок, агенты падают', /Лимиты подписок/],
    ['How do I verify a deleted forum topic in Telegram', /Telegram topics/],
  ];
  const sets = new Set();
  for (const [query, expected] of asks) {
    const items = recall(query);
    assert.match(items[0], expected, query);
    assert.ok(items.length <= 3, `${query}: ${items.length}`);
    sets.add(items.join('|'));
  }
  assert.equal(sets.size, asks.length);
  // No overlap at all: nothing is substituted, no filler, no reserved slot per type.
  assert.deepEqual(recall('Какая сегодня погода в Москве'), []);
  assert.deepEqual(recall('как это что нужно для the of and'), []);
  assert.deepEqual(recall(''), []);
});

test('Russian forms are normalised and a long card does not win by volume', t => {
  const { cmd, recall } = fixture(t);
  cmd('knowledge Сборка проекта запускается командой make');
  cmd(`knowledge ${'Прочее описание окружения и серверов. '.repeat(6).trim()} сборка`);
  cmd('knowledge Совсем другая тема про календарь');
  const items = recall('Как запустить сборки проекта');
  assert.match(items[0], /Сборка проекта запускается/);
  assert.doesNotMatch(items.join(), /календарь/);
});

test('type slots are not reserved: a lesson query returns only the lesson', t => {
  const { cmd, recall } = fixture(t);
  cmd('mission Надёжные релизы');
  cmd('goal Ускорить CI');
  cmd('lesson Миграции базы всегда делать с бэкапом');
  cmd('knowledge Сервер находится в Нидерландах');
  const items = recall('миграция базы данных');
  assert.equal(items.length, 1);
  assert.match(items[0], /Миграции базы/);
});

test('pinned cards stay, capped at three; project and global are searched together', t => {
  const { m, cmd, recall } = fixture(t);
  for (let i = 1; i <= 5; i++) { cmd(`knowledge Постоянное правило номер ${i}`); cmd(`pin ${i}`); }
  cmd('global preference Отчёт всегда начинать с вывода');
  assert.equal(recall('что-то постороннее').length, 3);
  const items = m.tool('B', { action: 'recall', text: 'как начать отчёт, вывод' }).items;
  assert.match(items.join(), /global .*Отчёт всегда/);
});

test('context carries data only for matches and counts hits honestly', t => {
  const { m, cmd } = fixture(t);
  cmd('knowledge Деплой на прод только после согласования');
  assert.match(m.context({ project: 'A', agent: 'x', query: 'Погода в Москве' }), /Memory data \(JSON\): \[\]/);
  assert.match(m.context({ project: 'A', agent: 'x', query: 'Задеплой на прод' }), /Деплой на прод/);
  const stats = JSON.parse(cmd('stats'));
  assert.equal(stats.contexts, 2);
  assert.equal(stats.hits, 1);
});
