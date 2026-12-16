// Private: Russian card text exercises the Russian stemmer hook (src/locales/ru/memory-text.mjs); it works whatever ORBIT_LANG is.
import test from 'node:test';
import assert from 'node:assert/strict';
import { stem, STOPWORDS, terms, termSet } from '../../src/orchestra/memory-text.mjs';

function sameStem(forms) {
  const stems = forms.map(stem);
  for (const s of stems) assert.equal(s, stems[0], `${forms.join(', ')} -> ${stems.join(', ')}`);
  assert.ok(stems[0].length >= 3);
}

test('русские словоформы склеиваются', () => {
  sameStem(['сборка', 'сборки', 'сборку', 'сборке']);
  sameStem(['деплой', 'деплоя', 'деплоем']);
  sameStem(['согласование', 'согласования', 'согласований']);
  sameStem(['лимит', 'лимиты', 'лимитов']);
  sameStem(['репозиторий', 'репозитория', 'репозиторию']);
  sameStem(['делегировать', 'делегирует']);
});

test('выкат/выкатить не ломаются', () => {
  assert.equal(stem('выкат'), stem('выката'));
  assert.equal(stem('выкатить'), 'выкат');
  assert.ok(stem('выкат').startsWith('выкат'));
});

test('английские словоформы', () => {
  sameStem(['build', 'builds', 'building']);
  sameStem(['deploy', 'deploys', 'deployed', 'deploying']);
  sameStem(['create', 'created', 'creating', 'creates']);
  assert.equal(stem('Build'), 'build');
  assert.equal(stem('run'), 'run');
  assert.equal(stem('css'), 'css');
});

test('числа и смешанные слова возвращаются как есть', () => {
  assert.equal(stem('v2'), 'v2');
  assert.equal(stem('2024'), '2024');
  assert.equal(stem('abcде'), 'abcде');
  assert.equal(stem(''), '');
  assert.equal(stem(null), '');
});

test('ё = е', () => {
  assert.equal(stem('ёлка'), stem('елка'));
  assert.equal(stem('Всё'), stem('все'));
  assert.deepEqual(terms('Ёжик'), terms('ежик'));
});

test('стоп-слова отфильтрованы и хранятся не в стемме', () => {
  for (const w of ['нужно', 'надо', 'это', 'как', 'для', 'что', 'the', 'a', 'an', 'of', 'to', 'for', 'and', 'is', 'are', 'with', 'how', 'what']) {
    assert.ok(STOPWORDS.has(w), w);
  }
  for (const w of STOPWORDS) assert.equal(w, w.toLowerCase().replace(/ё/g, 'е'));
  assert.deepEqual(terms('Как нужно сделать это для the build and what'), [stem('сделать'), 'build']);
  assert.ok(STOPWORDS.size >= 150);
});

test('смесь ru+en, повторы сохраняются, токены короче 2 символов отбрасываются', () => {
  const t = terms('Сборка проекта: build, builds и сборки; x 7 42 a');
  assert.deepEqual(t, [stem('сборка'), stem('проекта'), 'build', 'build', stem('сборки'), '42']);
  assert.equal(t[0], t[4]);
});

test('termSet и limit', () => {
  const s = termSet('лимит лимиты лимитов deploy deploys');
  assert.deepEqual([...s].sort(), [stem('лимит'), 'deploy'].sort());
  assert.deepEqual(terms('alpha beta gamma', 5), ['alpha']);
  assert.deepEqual(terms('alpha beta', 0).length, 2);
  assert.ok(termSet('alpha beta gamma', 11).has('beta'));
  assert.ok(!termSet('alpha beta gamma', 11).has('gamma'));
});

test('пустые и нестроковые входы', () => {
  for (const v of [undefined, null, 42, {}, [], '', '   ', '!!! ???']) {
    assert.deepEqual(terms(v), []);
    assert.equal(termSet(v).size, 0);
  }
});

test('кеш не ломает результат при переполнении', () => {
  for (let i = 0; i < 6000; i++) stem(`слово${i}`);
  for (let i = 0; i < 6000; i++) stem(`word${String.fromCharCode(97 + (i % 26))}${'x'.repeat(i % 7)}`);
  assert.equal(stem('сборки'), stem('сборка'));
});
