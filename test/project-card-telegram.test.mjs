process.env.ORBIT_LANG = 'en';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connectOrchestra } from '../src/orchestra/orchestra-bot.mjs';

const owner = 42;
function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'card-tg-'));
  const state = { onboarding: { step: 'done' }, contexts: {}, jobs: {}, history: {} };
  const sent = [];
  const dm = { chatId: owner, threadId: 0, projectKey: 'app', agentId: 'a', convId: 'main' };
  const api = connectOrchestra({ state, dir, owner, save() {}, getCtx: () => dm,
    getJobKey: c => `topic:${c.chatId}:${c.threadId}`, getProjectDir: () => null,
    registry: { list: () => ['a'].map(id => ({ id, resolvedBin: true })) },
    trusted: false, listProjects: () => ['app'], activeJobs: new Map(),
    enqueueTask: () => ({ queued: false }), stopJob: () => true,
    tgSend: async (chatId, threadId, text, opts) => { sent.push({ chatId, threadId, text, opts }); return { message_id: sent.length }; } });
  t.after(() => { api.close(); rmSync(dir, { recursive: true, force: true }); });
  return { api, sent, dm };
}
const buttons = message => (message.opts?.reply_markup?.inline_keyboard || message.reply_markup?.inline_keyboard || []).flat();
const find = (message, label) => buttons(message).find(b => b.text.includes(label));

test('an owner reply becomes a decision with a quiet notice; Undo and Restore work from its buttons', async t => {
  const { api, sent, dm } = setup(t);
  await api.autoEnable(dm, 'a');
  sent.length = 0;
  const data = api.ownerMessage(dm, { prompt: "don't touch it", displayTitle: "don't touch it", userMsgId: 7, ownerQuote: 'Rewrite the app payment module?' });
  assert.ok(data.cardRuling);
  await new Promise(resolve => setImmediate(resolve));
  const notice = sent.at(-1);
  assert.match(notice.text, /Decision #1 recorded/);
  assert.equal(notice.opts.disable_notification, true);
  let view;
  await api.callback(dm, find(notice, 'Undo').callback_data, p => { view = p; }, owner, 1);
  assert.match(view.text, /Decision #1: revoked/);
  await api.callback(dm, find(view, 'Restore').callback_data, p => { view = p; }, owner, 1);
  assert.match(view.text, /Decision #1: active/);
  // Someone else's press is ignored.
  let other = null;
  await api.callback(dm, find(view, '#1').callback_data, p => { other = p; }, 7, 1);
  assert.equal(other, null);
});

test('/card shows the board, a project card and the decisions list', async t => {
  const { api, sent, dm } = setup(t);
  await api.autoEnable(dm, 'a');
  api.ownerMessage(dm, { prompt: 'never use the staging database', displayTitle: 'never use the staging database', userMsgId: 8 });
  await api.command(dm, '/card', 'set app live v1 for all users');
  assert.match(sent.at(-1).text, /app · card/);
  assert.match(sent.at(-1).text, /Live: v1 for all users/);
  await api.command(dm, '/card', '');
  assert.match(sent.at(-1).text, /Projects/);
  assert.match(sent.at(-1).text, /app: v1 for all users/);
  await api.command(dm, '/card', 'decisions');
  assert.match(sent.at(-1).text, /never use the staging database/);
  await api.command(dm, '/card', 'revoke 1');
  assert.match(sent.at(-1).text, /Decision #1: revoked/);
  await api.command(dm, '/card', 'rule app keep the old checkout');
  assert.match(sent.at(-1).text, /Recorded: #2 \[app\] rule: «keep the old checkout»/);
});
