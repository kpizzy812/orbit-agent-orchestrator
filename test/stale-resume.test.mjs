import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isStaleResumeError, codexRolloutExists, freshThreadPrompt } from '../src/agents/stale-resume.mjs';

test('stale resume errors are recognised, ordinary failures are not', () => {
  assert.ok(isStaleResumeError('thread/resume failed: no rollout found for thread id 87f6a83a-b083-4351-b4b7-89f91c2f16ff (code -32600)'));
  assert.ok(isStaleResumeError('', 'No conversation found with session ID: abc'));
  assert.ok(!isStaleResumeError('rate limit exceeded, try later'));
  assert.ok(!isStaleResumeError('', ''));
});

test('codexRolloutExists: found, missing, and unknown when there is no sessions dir', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-home-'));
  try {
    assert.equal(codexRolloutExists(home, '87f6a83a-b083-4351-b4b7-89f91c2f16ff'), null);
    const day = path.join(home, 'sessions', '2026', '12', '15');
    fs.mkdirSync(day, { recursive: true });
    const id = '01a27b51-0a5a-77f1-9b30-bd24e01cbf08';
    fs.writeFileSync(path.join(day, `rollout-2026-12-15T21-07-18-${id}.jsonl`), '{}\n');
    assert.equal(codexRolloutExists(home, id), true);
    assert.equal(codexRolloutExists(home, '87f6a83a-b083-4351-b4b7-89f91c2f16ff'), false);
    assert.equal(codexRolloutExists(home, '../x'), false);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('fresh thread prompt carries the task and a short context tail', () => {
  assert.equal(freshThreadPrompt('do it', []), 'do it');
  const p = freshThreadPrompt('do it', [{ role: 'user', text: 'earlier ask' }, { role: 'assistant', text: 'earlier answer' }]);
  assert.match(p, /earlier ask/);
  assert.match(p, /earlier answer/);
  assert.ok(p.endsWith('do it'));
});

test('bot wires the stale-resume retry once per task and keeps the queue', () => {
  const src = fs.readFileSync(new URL('../src/bot/bot.mjs', import.meta.url), 'utf8');
  assert.match(src, /!task\.freshRetry && convId && exitCode !== 0/);
  assert.match(src, /for \(const queued of getQueue\(jobKey\)\) if \(queued\.explicitConvId === dead\)/);
  assert.match(src, /persistJob\(jobKey, retry\);\s+await runNextTask\(retry\)/);
});
