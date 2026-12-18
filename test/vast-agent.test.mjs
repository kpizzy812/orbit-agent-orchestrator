import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentRegistry } from '../src/agents/agents.mjs';

test('Vast appears as a separate Claude-compatible agent with independent conversation IDs', () => {
  const registry = createAgentRegistry();
  const vast = registry.getExact('vast');
  const claude = registry.getExact('claude');
  assert.equal(vast.id, 'vast');
  // Vast = Claude args plus the ready toolkit MCP (search, fetch, workspace).
  const vastArgs = vast.buildArgs({ prompt: 'Create a project', convId: 'abc' });
  const cfg = vastArgs.indexOf('--mcp-config');
  assert.ok(cfg > 0);
  assert.ok(JSON.parse(vastArgs[cfg + 1]).mcpServers['agy-toolkit']);
  assert.deepEqual(vastArgs.filter((_, i) => i !== cfg && i !== cfg + 1), claude.buildArgs({ prompt: 'Create a project', convId: 'abc' }));
  const acc = { streamed: '', subagents: new Map() };
  vast.parseLine(JSON.stringify({ type: 'result', session_id: 'vast-chat', result: 'done' }), acc);
  assert.equal(acc.convId, 'vast-chat');
  assert.equal(acc.finalText, 'done');
});
