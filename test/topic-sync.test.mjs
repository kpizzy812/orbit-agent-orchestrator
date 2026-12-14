import test from 'node:test';
import assert from 'node:assert/strict';
import { topicCandidates, isDeletedTopicError, parseList, parsePurgeSpec } from '../src/bot/topic-sync.mjs';

const projects = ['_archive', '_secrets', '_tools', 'api', 'site', 'zz-old'];

test('folders starting with an underscore get no topic, _root stays', () => {
  const { wanted, skippedService } = topicCandidates(projects);
  assert.deepEqual(wanted, ['_root', 'api', 'site', 'zz-old']);
  assert.deepEqual(skippedService, ['_archive', '_secrets', '_tools']);
});

test('env exclude list supports names and prefix*, include overrides both', () => {
  const exclude = parseList('zz-old, si*');
  assert.deepEqual(topicCandidates(projects, { exclude }).wanted, ['_root', 'api']);
  const include = parseList('_tools site');
  const r = topicCandidates(projects, { exclude, include });
  assert.deepEqual(r.wanted, ['_root', '_tools', 'api', 'site']);
  assert.deepEqual(r.skippedService, ['_archive', '_secrets', 'zz-old']);
  assert.deepEqual(topicCandidates(projects, { exclude: ['_root'] }).wanted[0], '_root');   // the root key cannot be excluded
});

test('only a deleted-topic answer from Telegram counts as deleted', () => {
  const err = (description) => Object.assign(new Error(`TG sendChatAction failed: ${description}`), { tgData: { description } });
  assert.equal(isDeletedTopicError(err('Bad Request: message thread not found')), true);
  assert.equal(isDeletedTopicError(err('Bad Request: TOPIC_DELETED')), true);
  assert.equal(isDeletedTopicError(err('Bad Request: TOPIC_CLOSED')), false);
  assert.equal(isDeletedTopicError(err('Forbidden: bot is not a member of the supergroup chat')), false);
  assert.equal(isDeletedTopicError(new Error('fetch failed')), false);
});

test('purge list parses chat:thread pairs and ignores junk and the general topic', () => {
  assert.deepEqual(parsePurgeSpec('-100:70, -100:72 bad 5:1 x:y'), [{ chatId: -100, threadId: 70 }, { chatId: -100, threadId: 72 }]);
  assert.deepEqual(parsePurgeSpec(''), []);
});
