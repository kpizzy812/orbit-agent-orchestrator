import test from 'node:test';
import assert from 'node:assert/strict';
import { claimQuotaPause, CONTINUE_PROMPT, detectQuota, quotaMessage, recordQuotaPause } from '../src/bot/quota-pause.mjs';
import { safeProject } from '../src/bot/restart-report.mjs';

const task = (id = 1, chatId = 10, extra = {}) => ({ id, chatId, threadId: 0, jobKey: `j${chatId}`, projectKey: '/srv/x/my-app', agentId: 'claude', workdir: '/srv/x/my-app', prompt: 'SECRET', ...extra });
const pause = (state, t = task(), extra = {}) => recordQuotaPause(state, t, { convId: 'c1', project: safeProject(t.projectKey), ...extra });

test('detects quota only on failed exit; ordinary errors are not quota', () => {
  assert.ok(detectQuota(1, 'Error: usage limit reached. Your limit resets at 3pm UTC'));
  assert.equal(detectQuota(1, 'Error: usage limit reached. Your limit resets at 3pm UTC', '', Date.UTC(2026, 11, 13, 12)).resetHint, 'in 3h (until 13.12 15:00 UTC)');
  assert.equal(detectQuota(1, 'usage limit reached, resets at 3pm').resetHint, '3pm');
  assert.ok(detectQuota(1, '429 Too Many Requests'));
  assert.ok(detectQuota(1, 'RESOURCE_EXHAUSTED: quota exceeded'));
  assert.equal(detectQuota(0, 'usage limit reached'), null);
  assert.equal(detectQuota(null, 'usage limit reached'), null);
  assert.equal(detectQuota(1, 'ENOENT: no such file'), null);
  assert.equal(detectQuota(2, 'syntax error near line 429'), null);
});

test('stored state has no stderr, prompt or secrets; message is compact', () => {
  const state = {};
  const p = pause(state, task(), { resetHint: '3pm' });
  const json = JSON.stringify(state);
  assert.doesNotMatch(json, /SECRET|prompt|stderr/);
  assert.doesNotMatch(quotaMessage(p), /\/srv/);
  assert.match(quotaMessage(p), /my-app/);
  assert.match(quotaMessage(p), /no auto-retry or provider switch/);
});

test('double click continues once; other chat and thread are rejected', () => {
  const state = {};
  const p = pause(state);
  assert.equal(claimQuotaPause(state, p.id, 99, 0).error, 'missing');
  assert.equal(claimQuotaPause(state, p.id, 10, 5).error, 'missing');
  const first = claimQuotaPause(state, p.id, 10, 0);
  assert.equal(first.pause.convId, 'c1');
  assert.equal(claimQuotaPause(state, p.id, 10, 0).error, 'used');
});

test('survives restart (plain JSON), expires, requires conversation, one waiting pause per queue', () => {
  const state = {};
  const p = pause(state, task(1), { now: 1000 });
  const reloaded = JSON.parse(JSON.stringify(state));
  assert.ok(claimQuotaPause(reloaded, p.id, 10, 0, 2000).pause);
  assert.equal(claimQuotaPause(JSON.parse(JSON.stringify(state)), p.id, 10, 0, 1000 + 4 * 24 * 3600 * 1000).error, 'expired');
  const s2 = {};
  const noconv = recordQuotaPause(s2, task(2), { convId: null, project: 'x' });
  assert.equal(claimQuotaPause(s2, noconv.id, 10, 0).error, 'noconv');
  const s3 = {};
  pause(s3, task(1)); pause(s3, task(2));
  assert.equal(Object.keys(s3.quotaPauses).length, 1);
});

test('continuation prompt revokes old permissions and repeats nothing', () => {
  assert.match(CONTINUE_PROMPT, /do not repeat what is already done/);
  assert.match(CONTINUE_PROMPT, /ask for confirmation again/);
});
