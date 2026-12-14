import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { countWatches, recordBoot, restartReportParts, restartScope } from '../src/bot/restart-report.mjs';

const OWNER = 100;
const FORUM = -1001;
const OTHER = -1002;
const T0 = new Date(2026, 11, 13, 3, 0).getTime();
const task = (id, chatId, threadId, project) => ({ id, chatId, threadId, projectKey: `/srv/${project}` });

// private DM (thread 0), forum topic 5, forum topic 6, forum General, and an unrelated group
const tasks = [task(1, OWNER, 0, 'dm-proj'), task(2, FORUM, 5, 'topic5-proj'), task(3, FORUM, 6, 'topic6-proj'),
  task(4, FORUM, 0, 'general-proj'), task(5, OTHER, 0, 'other-group-proj')];
const jobs = Object.fromEntries(tasks.map(t => [`j${t.id}`, { active: t }]));
const log = recordBoot(undefined, jobs, T0);
const watches = {
  a: { chatId: OWNER, threadId: 0 }, b: { chatId: FORUM, threadId: 5 }, c: { chatId: FORUM, threadId: 5 },
  d: { chatId: FORUM, threadId: 6 }, e: { chatId: FORUM, threadId: 0 }, f: { chatId: OTHER, threadId: 0 },
};
const report = (scopeArgs) => {
  const scope = restartScope({ ownerId: OWNER, ownerMode: true, ...scopeArgs });
  const text = restartReportParts(log, jobs, { chatId: scope.chatId, threadId: scope.threadId, scopeLabel: scope.label, watches: countWatches(watches, scope), now: T0 }).join('\n');
  return { scope, text };
};
const names = ['dm-proj', 'topic5-proj', 'topic6-proj', 'general-proj', 'other-group-proj'];
const only = (text, ...keep) => names.forEach(n => assert.equal(text.includes(n), keep.includes(n), `${n} in:\n${text}`));

test('forum topic: report and watch count are limited to that topic, even for the admin', () => {
  const t5 = report({ chatType: 'supergroup', chatId: FORUM, threadId: 5 });
  only(t5.text, 'topic5-proj');
  assert.match(t5.text, /Scope: this topic only/);
  assert.match(t5.text, /Waiting for an external event: 2 \(\/watches\)/);
  const t6 = report({ chatType: 'supergroup', chatId: FORUM, threadId: 6 });
  only(t6.text, 'topic6-proj');
  assert.match(t6.text, /event: 1 \(/);
});

test('forum General discussion shows only General, not topics or other chats', () => {
  const general = report({ chatType: 'supergroup', chatId: FORUM, threadId: 0 });
  only(general.text, 'general-proj');
  assert.match(general.text, /Scope: the general discussion of this chat only/);
  assert.match(general.text, /event: 1 \(/);
});

test('admin or personal owner in a group never gets the all-chats overview; a non-owner mode never does', () => {
  for (const ownerMode of [true, false]) {
    const group = report({ chatType: 'supergroup', chatId: FORUM, threadId: 0, ownerMode });
    assert.equal(group.scope.chatId, FORUM);
    only(group.text, 'general-proj');
  }
  const client = report({ chatType: 'private', chatId: OWNER, threadId: 0, ownerMode: false });
  assert.equal(client.scope.chatId, OWNER);
  only(client.text, 'dm-proj');
  assert.match(client.text, /Scope: this chat/);
});

test('private owner chat gives the labelled all-chats overview with matching counters', () => {
  const dm = report({ chatType: 'private', chatId: OWNER, threadId: 0 });
  only(dm.text, ...names);
  assert.match(dm.text, /Scope: all chats \(owner overview in private\)/);
  assert.match(dm.text, /Waiting for an external event: 6 in all chats; list: \/watches in the relevant topic/);
  const wrongPrivate = report({ chatType: 'private', chatId: 555, threadId: 0 }); // some other private chat id
  assert.equal(wrongPrivate.scope.chatId, 555);
  only(wrongPrivate.text); // nothing of anyone else's
});

test('empty scope states its coverage and leaks no counts or names', () => {
  const none = report({ chatType: 'supergroup', chatId: FORUM, threadId: 9 });
  assert.match(none.text, /Scope: this topic only\nNo entries after the restart/);
  only(none.text);
  assert.doesNotMatch(none.text, /\d{3,}|Entries:/); // no ids or foreign totals
});

test('/restart handler derives scope from the message, not from admin mode alone', () => {
  const src = readFileSync(new URL('../src/bot/bot.mjs', import.meta.url), 'utf8');
  const a = src.indexOf("if (cmd === '/restart'"), b = src.indexOf("if (cmd === '/status')", a);
  const block = src.slice(a, b);
  assert.match(block, /restartScope\(\{ chatType: msg\.chat\.type, chatId, threadId, ownerId: OWNER_ID, ownerMode: ADMIN_MODE \|\| !WORKER_MODE \}\)/);
  assert.doesNotMatch(block, /chatId:\s*ADMIN_MODE/);
  // the command is reachable only by the authorised owner: same gate as every handled message
  assert.match(src, /from\?\.id === OWNER_ID/);
});

test('/watches list and the /restart counter use the same chat+thread rule', () => {
  const src = readFileSync(new URL('../src/bot/bot.mjs', import.meta.url), 'utf8');
  assert.match(src, /watch\.chatId === chatId && watch\.threadId === threadId/);
  const scope = restartScope({ chatType: 'supergroup', chatId: FORUM, threadId: 5, ownerId: OWNER, ownerMode: true });
  assert.equal(countWatches(watches, scope), Object.values(watches).filter(w => w.chatId === FORUM && w.threadId === 5).length);
});
