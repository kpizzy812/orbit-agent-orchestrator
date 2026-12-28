// The owner's answers to the acceptance feed in Russian, as they are typed and as a voice note is transcribed.
import test from 'node:test';
import assert from 'node:assert/strict';

const { readFeedAnswer, resolveFeedAnswer } = await import('../../src/orchestra/feed-words.mjs');
const { ownDecision } = await import('../../src/orchestra/feed.mjs');

const cards = [1, 2, 3, 4].map(n => ({ n, open: true }));
const read = (text, replied = null, list = cards) => resolveFeedAnswer(readFeedAnswer(text), list, replied);
const short = out => out?.problem ? '?' : out && out.answers.map(a => `${a.n}${a.verdict}${a.note ? `(${a.note})` : ''}`).join(' ');

test('ответы, которые читаются однозначно', () => {
  for (const [text, want, replied] of [
    ['первые три да, четвёртую переделай', '1yes 2yes 3yes 4redo'],
    ['Первые три да, четвёртую переделай: машина едет слишком быстро, да и звук тихий', '1yes 2yes 3yes 4redo(машина едет слишком быстро, да и звук тихий)'],
    ['Так, ну первая — да, вторая — тоже да.', '1yes 2yes'],
    ['1, 2 и 4 да', '1yes 2yes 4yes'],
    ['с первой по третью да', '1yes 2yes 3yes'],
    ['все да, кроме второй', '1yes 3yes 4yes'],
    ['вторую переделай: убери дым, остальные да', '1yes 2redo(убери дым) 3yes 4yes'],
    ['первая да, вторая нет, потому что темно, третью переделай: тени, 4 дальше', '1yes 2no(потому что темно) 3redo(тени) 4later'],
    ['нет, переделай четвёртую: темно', '4redo(темно)'],
    ['последнюю переделай: Ёлка пропала', '4redo(Ёлка пропала)'],
    ['да', '2yes', 2],
    ['нет, потому что темно', '3no(потому что темно)', 3],
    ['переделай: свет плохой, вторая фара не горит', '1redo(свет плохой, вторая фара не горит)', 1],
    ['дальше', '4later', 4],
  ]) assert.equal(short(read(text, replied)), want, text);
  assert.equal(short(read('да', null, [{ n: 1, open: false }, { n: 2, open: true }])), '2yes');
});

test('неоднозначное не угадывается', () => {
  for (const text of ['да', 'да, четвёртую переделай', 'первая да, но свет поправь', 'первая да?', 'первая да, если тесты зелёные', 'первая да, первая нет', 'пятая да', 'не первые три да',
    'переделай вторую и третью: темно', 'четвёртую переделай слишком темно вторая да', '> первые три да\nпервая да, влей в main']) assert.equal(short(read(text)), '?', text);
  for (const text of ['покажи ленту', 'что там по серверу', '> первые три да']) assert.equal(read(text), null, text);
});

test('свои заявки у денег, удаления, доступов и живых игроков; игра про то же самое в ленту входит', () => {
  for (const text of ['Новые цены включены для живых игроков', 'Удалена база данных на боевом сервере', 'Подключены реальные деньги']) assert.ok(ownDecision(text), text);
  for (const text of ['Деньги из сейфа теперь видно в сумке', 'Кровь на асфальте темнее', 'Два живых игрока видят друг друга на одном сервере', 'Полицейские стреляют точнее']) assert.equal(ownDecision(text), null, text);
});
