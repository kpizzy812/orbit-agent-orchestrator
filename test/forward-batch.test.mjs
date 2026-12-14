import test from 'node:test';
import assert from 'node:assert/strict';
import { forwardSender, isForwarded, buildBatchPrompt } from '../src/bot/forward-batch.mjs';

test('forwardSender handles modern and legacy forward metadata', () => {
  assert.equal(forwardSender({ forward_origin: { type: 'user', sender_user: { first_name: 'Example', last_name: 'K' } } }), 'Example K');
  assert.equal(forwardSender({ forward_origin: { type: 'hidden_user', sender_user_name: 'Author' } }), 'Author');
  assert.equal(forwardSender({ forward_origin: { type: 'channel', chat: { title: 'News' } } }), 'News');
  assert.equal(forwardSender({ forward_sender_name: 'Old' }), 'Old');
  assert.equal(forwardSender({ forward_date: 1 }), 'an unknown sender');
});

test('isForwarded detects forwards only', () => {
  assert.equal(isForwarded({ forward_origin: { type: 'user' } }), true);
  assert.equal(isForwarded({ text: 'hi' }), false);
});

test('buildBatchPrompt merges forwards into one prompt and separates the user instruction', () => {
  const r = buildBatchPrompt([
    { forwarded: true, sender: 'Example', text: 'a [photo: /tmp/1.jpg]' },
    { forwarded: true, sender: 'Author', text: 'error demo' },
    { forwarded: false, text: 'What is going on here?' },
  ]);
  assert.equal(r.count, 2);
  assert.match(r.prompt, /\[1\] Forwarded from Example/);
  assert.match(r.prompt, /\[2\] Forwarded from Author/);
  assert.match(r.prompt, /The user's request for this batch:\nWhat is going on here\?/);
  assert.match(buildBatchPrompt([{ forwarded: true, sender: 'X', text: '' }]).prompt, /briefly say what is in it/);
});
