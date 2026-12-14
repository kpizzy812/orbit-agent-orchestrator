import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentRegistry } from '../src/agents/agents.mjs';

test('Vast appears as a separate Claude-compatible agent with independent conversation IDs', () => {
  const registry = createAgentRegistry();
  const vast = registry.getExact('vast');
  const claude = registry.getExact('claude');
  assert.equal(vast.id, 'vast');
  assert.deepEqual(vast.buildArgs({ prompt: 'Create a project', convId: 'abc' }),
    claude.buildArgs({ prompt: 'Create a project', convId: 'abc' }));
  const acc = { streamed: '', subagents: new Map() };
  vast.parseLine(JSON.stringify({ type: 'result', session_id: 'vast-chat', result: 'done' }), acc);
  assert.equal(acc.convId, 'vast-chat');
  assert.equal(acc.finalText, 'done');
});
