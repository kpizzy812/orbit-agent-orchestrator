import test from 'node:test';
import assert from 'node:assert/strict';
import { claudeModelList } from '../src/agents/claude-models.mjs';
import { resolveModel } from '../src/bot/status-view.mjs';
test('claude list has aliases with versions and explicit ids', () => {
  const l = claudeModelList();
  assert.ok(l.some(m => m.id === 'opus' && m.label === 'Claude Opus (5.5)'));
  assert.ok(l.some(m => m.id === 'claude-fable-5-2' && m.label === 'Claude Fable 5.2'));
  assert.ok(l.some(m => m.id === 'claude-opus-5-6' && m.label === 'Claude Opus 5.6'));
  assert.ok(l.some(m => m.id === 'claude-sonnet-5-6'));
  assert.equal(resolveModel({ agent: { id: 'claude' }, model: 'sonnet' }), 'Claude Sonnet 5.5');
});
