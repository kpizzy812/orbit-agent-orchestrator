import test from 'node:test';
import assert from 'node:assert/strict';
import { authorizeWorkerRequest, collectFileIds, recoveredOwnerVoiceIds } from '../src/gateway/gateway-policy.mjs';
import { uploadForm } from '../src/gateway/worker-transport.mjs';

const files = new Set(['my-file']);
const callbacks = new Set(['my-callback']);
const paths = new Set(['files/my-file']);
const authorize = (method, payload) => authorizeWorkerRequest(123, method, payload, files, callbacks, paths);

test('restricts all chat methods to the worker owner in a private chat', () => {
  for (const method of ['sendMessage', 'sendRichMessage', 'sendPhoto', 'sendDocument', 'sendChatAction', 'editMessageText', 'editMessageReplyMarkup', 'deleteMessage', 'getChat']) {
    assert.equal(authorize(method, { chat_id: 123 }), true, method);
    assert.equal(authorize(method, { chat_id: 456 }), false, method);
    assert.equal(authorize(method, { chat_id: -123 }), false, method);
    assert.equal(authorize(method, { chat_id: 123, message_thread_id: 1 }), false, method);
    assert.equal(authorize(method, { chat_id: 123, inline_message_id: 'other' }), false, method);
  }
});

test('trusted admin may use only chats where they sent updates', () => {
  const chats = new Set([-789]);
  const admin = (method, payload) => authorizeWorkerRequest(123, method, payload, files, callbacks, paths, chats);
  assert.equal(admin('sendMessage', { chat_id: -789, message_thread_id: 3 }), true);
  assert.equal(admin('sendPhoto', { chat_id: -789, message_thread_id: 3 }), true);
  assert.equal(admin('sendMessage', { chat_id: -999 }), false);
  for (const method of ['createForumTopic', 'closeForumTopic', 'reopenForumTopic', 'deleteForumTopic', 'pinChatMessage']) {
    assert.equal(admin(method, { chat_id: -789, message_thread_id: 3 }), true, method);
    assert.equal(admin(method, { chat_id: -999, message_thread_id: 3 }), false, method);
    assert.equal(admin(method, { chat_id: 123 }), false, method);
    assert.equal(authorize(method, { chat_id: -789, message_thread_id: 3 }), false, method);
  }
});

test('rejects polling and unapproved worker methods', () => {
  for (const method of ['getUpdates', 'setWebhook', 'getMe', 'forwardMessage', 'copyMessage', 'setMyCommands']) {
    assert.equal(authorize(method, { chat_id: 123 }), false, method);
  }
  assert.equal(authorize('sendMessage', null), false);
  assert.equal(authorize('sendMessage', []), false);
});

test('requires a delivered callback and file for each worker', () => {
  assert.equal(authorize('answerCallbackQuery', { callback_query_id: 'my-callback' }), true);
  assert.equal(authorize('answerCallbackQuery', { callback_query_id: 'other-callback' }), false);
  assert.equal(authorize('getFile', { file_id: 'my-file' }), true);
  assert.equal(authorize('getFile', { file_id: 'other-file' }), false);
  assert.equal(authorize('downloadFile', { file_path: 'files/my-file' }), true);
  assert.equal(authorize('downloadFile', { file_path: 'files/other-file' }), false);
  assert.deepEqual(collectFileIds({ photo: [{ file_id: 'a' }], voice: { file_id: 'b' }, document: { file_id: 'c' } }), ['a', 'b', 'c']);
  assert.deepEqual(collectFileIds({ rich_message: { blocks: [{ blocks: [{ video: { file_id: 'clip' } }] }] } }), ['clip']);
  assert.deepEqual(collectFileIds({ video: { file_id: 'v' }, video_note: { file_id: 'n' }, animation: { file_id: 'g' } }), ['v', 'n', 'g']);
});

test('only trusted owner voice file IDs are allowed to resume from worker state', () => {
  const voice = (fileId, voiceSenderId = 123) => ({ voiceSenderId, telegramVoice: { fileId } });
  const pending = [{ active: voice('active'), steer: voice('interrupt'), queued: [voice('queued'), voice('other', 456), voice('active')] }];
  assert.deepEqual(recoveredOwnerVoiceIds(pending, 123, false), []);
  assert.deepEqual(recoveredOwnerVoiceIds(pending, 123, true), ['active', 'interrupt', 'queued']);
});

test('a video upload keeps its measures, thumbnail and silence; unknown fields and wrong values stay behind', async () => {
  const b64 = text => Buffer.from(text).toString('base64');
  const form = uploadForm('sendVideo', { chat_id: -987, message_thread_id: 5, caption: 'clip', filename: '../reel.mp4', bytes: b64('video'), width: 1080, height: 1920, duration: 24,
    supports_streaming: true, disable_notification: true, thumbnail: b64('jpeg'), reply_markup: 'x' });
  assert.deepEqual([...form.keys()].sort(), ['caption', 'chat_id', 'disable_notification', 'duration', 'height', 'message_thread_id', 'supports_streaming', 'thumbnail', 'video', 'width']);
  assert.deepEqual([form.get('width'), form.get('height'), form.get('duration')], ['1080', '1920', '24']);
  assert.equal(form.get('video').name, 'reel.mp4');
  assert.equal(await form.get('thumbnail').text(), 'jpeg');
  assert.deepEqual([...uploadForm('sendPhoto', { chat_id: 1, filename: 'a.jpg', bytes: b64('x'), width: 5, thumbnail: b64('x') }).keys()], ['chat_id', 'photo']);
  const file = uploadForm('sendDocument', { chat_id: 1, filename: 'a.mp4', bytes: b64('x'), width: 5, disable_content_type_detection: true, thumbnail: b64('jpeg') });
  assert.deepEqual([...file.keys()].sort(), ['chat_id', 'disable_content_type_detection', 'document', 'thumbnail']);
  assert.equal(uploadForm('sendDocument', { chat_id: 1, filename: 'a.mp4', bytes: b64('x') }).has('disable_content_type_detection'), false);
  assert.equal(uploadForm('sendVideo', { chat_id: 1, filename: 'a.mp4', bytes: b64('x'), width: 'wide' }).get('width'), null);
  assert.throws(() => uploadForm('sendVideo', { chat_id: 1, filename: 'a.mp4', bytes: '' }), /45 MB/);
});
