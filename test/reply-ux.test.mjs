import test from 'node:test';
import assert from 'node:assert/strict';
import { quoteVoiceLead, voiceTranscriptPrefix, formatMarkdownToHtml } from '../src/bot/telegram-format.mjs';
import { createCopyStore, COPY_TEXT_LIMIT } from '../src/bot/reply-copy.mjs';

test('voice lead becomes a blockquote with a blank line before the reply', () => {
  assert.equal(quoteVoiceLead('🎤 buy milk\nDone, added.'), '> 🎤 buy milk\n\nDone, added.');
  assert.equal(quoteVoiceLead('🎤 buy milk\n\n\nAnswer'), '> 🎤 buy milk\n\nAnswer');
  assert.equal(quoteVoiceLead('🎤 just the gist'), '> 🎤 just the gist');
});

test('plain replies are untouched', () => {
  for (const s of ['Hello\n🎤 not at the start', '> already a quote', '', 'text']) assert.equal(quoteVoiceLead(s), s);
});

test('bot-made transcript prefix quotes every line and ends with a blank line', () => {
  assert.equal(voiceTranscriptPrefix('one\ntwo'), '> 🎤 one\n> two\n\n');
  const html = formatMarkdownToHtml(`${voiceTranscriptPrefix('one')}Answer`);
  assert.equal(html, '<blockquote>🎤 one</blockquote>\n\nAnswer');
});

test('short reply: copy_text carries the whole text', () => {
  const store = createCopyStore();
  const text = 'a'.repeat(COPY_TEXT_LIMIT);
  const markup = store.withCopy(undefined, text);
  assert.deepEqual(markup.inline_keyboard, [[{ text: '📋 Copy', copy_text: { text } }]]);
});

test('long reply: callback button, full text recoverable, within callback_data limit', () => {
  const store = createCopyStore();
  const text = 'word '.repeat(2000);
  const btn = store.button(text);
  assert.ok(btn.callback_data.startsWith('cp:') && Buffer.byteLength(btn.callback_data) <= 64);
  assert.equal(btn.copy_text, undefined);
  assert.equal(store.get(btn.callback_data), text.trim());
  assert.equal(store.get('cp:nope'), null);
});

test('copy row is appended after existing buttons without touching them', () => {
  const store = createCopyStore();
  const approval = { inline_keyboard: [[{ text: '✅ Yes', callback_data: 'ok:1' }, { text: '❌ No', callback_data: 'no:1' }], [{ text: '⏹ Stop', callback_data: 'stopj:3' }]] };
  const out = store.withCopy(approval, 'answer');
  assert.deepEqual(out.inline_keyboard.slice(0, 2), approval.inline_keyboard);
  assert.equal(out.inline_keyboard.length, 3);
  assert.equal(out.inline_keyboard[2][0].copy_text.text, 'answer');
  assert.equal(approval.inline_keyboard.length, 2, 'input not mutated');
  assert.equal(store.withCopy(approval, '  '), approval);
});

test('store evicts oldest tokens', () => {
  const store = createCopyStore({ max: 2 });
  const tokens = ['x', 'y', 'z'].map((c) => store.button(c.repeat(300)).callback_data);
  assert.equal(store.get(tokens[0]), null);
  assert.equal(store.get(tokens[2]), 'z'.repeat(300));
});
