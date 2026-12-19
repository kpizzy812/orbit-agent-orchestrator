import test from 'node:test';
import assert from 'node:assert/strict';
import { liveDraft } from '../src/miniapp/web/voice.js';

const make = () => {
  const toggles = [];
  const row = { hidden: true, classList: { toggle: c => toggles.push(c), remove() {} } };
  return { row, text: { textContent: '' }, close: {}, toggles };
};

test('live draft paints during speech and clears when the phrase is sent', () => {
  const { row, text, close } = make();
  const box = liveDraft(row, text, close);
  box.set('hello there');
  assert.deepEqual([row.hidden, text.textContent], [false, 'hello there']);
  box.set('hello there my friend');
  assert.equal(text.textContent, 'hello there my friend');
  box.clear();
  assert.deepEqual([row.hidden, text.textContent], [true, '']);
});

test('close button hides the draft until new speech starts', () => {
  const { row, text, close } = make();
  const box = liveDraft(row, text, close);
  box.set('long draft');
  close.onclick({ stopPropagation() {} });
  assert.equal(row.hidden, true);
  box.set('long draft more');
  assert.equal(row.hidden, true, 'a dismissed draft stays hidden while the same speech continues');
  box.set('');
  box.set('next phrase');
  assert.equal(row.hidden, false);
});

test('tap on the text expands and collapses it', () => {
  const { row, text, close, toggles } = make();
  liveDraft(row, text, close);
  text.onclick();
  assert.deepEqual(toggles, ['open']);
});
