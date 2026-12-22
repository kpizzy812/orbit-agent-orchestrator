import test from 'node:test';
import assert from 'node:assert/strict';
import { claudeModelList } from '../src/agents/claude-models.mjs';
import { resolveModel, aliasTarget } from '../src/bot/status-view.mjs';
test('claude list has only explicit versions, newest first', () => {
  const l = claudeModelList();
  assert.deepEqual(l.map(m => m.id), ['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2']);
  assert.ok(!l.some(m => !m.id.startsWith('claude-')));
  assert.equal(aliasTarget('opus'), 'claude-opus-5-5');
  assert.equal(resolveModel({ agent: { id: 'claude' }, model: 'sonnet' }), 'Claude Sonnet 5.5');
});
