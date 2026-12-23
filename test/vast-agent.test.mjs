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
  assert.ok(JSON.parse(vastArgs[cfg + 1]).mcpServers['orbit-toolkit']);
  // Beyond the toolkit config Vast adds its rules (system prompt) and one web fetcher; everything else is Claude's own arguments.
  const strip = (args) => args.filter((_, i) => !['--mcp-config', '--disallowedTools', '--append-system-prompt'].includes(args[i - 1]) && !['--mcp-config', '--disallowedTools', '--append-system-prompt'].includes(args[i]));
  assert.deepEqual(strip(vastArgs), strip(claude.buildArgs({ prompt: 'Create a project', convId: 'abc' })));
  assert.match(vastArgs[vastArgs.indexOf('--append-system-prompt') + 1], /cloud_contract/);
  assert.match(vastArgs[vastArgs.indexOf('--disallowedTools') + 1], /WebFetch/);
  const acc = { streamed: '', subagents: new Map() };
  vast.parseLine(JSON.stringify({ type: 'result', session_id: 'vast-chat', result: 'done' }), acc);
  assert.equal(acc.convId, 'vast-chat');
  assert.equal(acc.finalText, 'done');
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { vastSystemPrompt, withVastPrompt } from '../src/vast/vast-prompt.mjs';
import { duplicateBridgeServers } from '../src/agents/agents.mjs';

const arg = (args, flag) => args[args.indexOf(flag) + 1];

test('Vast prompt: code goes to the contractor, browser repeats are forbidden, examples are given; roles differ', () => {
  const leader = vastSystemPrompt({ role: 'leader' }), worker = vastSystemPrompt({ role: 'worker' });
  for (const text of [leader, worker]) {
    assert.match(text, /cloud_contract/);
    assert.match(text, /Always call the FULL name/);
    assert.match(text, /git apply/);
    assert.match(text, /NEVER navigate to the URL you are already on/);
    assert.match(text, /at most 10 browser calls/);
    assert.match(text, /task_file_save: \{"path"/);
    assert.doesNotMatch(text, /workspace_save/);
  }
  assert.match(leader, /orchestra_delegate: \{"project"/);
  assert.match(leader, /orchestra_schedule: \{"minutes": 2/);
  assert.doesNotMatch(worker, /orchestra_delegate/);
  assert.match(worker, /project worker/);
  assert.equal(withVastPrompt('Workspace rules.', { role: 'worker' }).startsWith('Workspace rules.\n\n'), true);
  assert.equal(withVastPrompt(null, { role: 'worker' }), worker);
});

test('Vast buildArgs: role picks the prompt, bot rules are kept, WebFetch is off, the browser guard hook rides only with a browser', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vast-home-'));
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: {
    'legacy-bridge': { command: 'node', args: ['/opt/x/scripts/agent-bridge.mjs'] }, other: { command: 'node', args: ['/opt/x/other.mjs'] }, 'agy-bot': { command: 'node', args: ['/opt/x/scripts/agent-bridge.mjs'] }, orbit: { command: 'node', args: ['/opt/x/scripts/agent-bridge.mjs'] } } }));
  // The bot's own copy is "orbit"; the old "agy-bot" name in a host config is now a duplicate like any custom name.
  assert.deepEqual(duplicateBridgeServers({ HOME: home }), ['legacy-bridge', 'agy-bot']);
  assert.deepEqual(duplicateBridgeServers({ HOME: home, ORBIT_MCP_NAME: 'agy-bot' }), ['legacy-bridge', 'orbit']);
  assert.deepEqual(duplicateBridgeServers({ HOME: path.join(home, 'none') }), []);
  const vast = createAgentRegistry({ HOME: home }).getExact('vast');
  const plain = vast.buildArgs({ prompt: 'p', role: 'leader', appendSystemPrompt: 'Workspace rules.', disallowedTools: ['WebSearch'], settings: { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [] }] } } });
  const system = arg(plain, '--append-system-prompt');
  assert.match(system, /^Workspace rules\./);
  assert.match(system, /orchestrator leader/);
  assert.deepEqual(arg(plain, '--disallowedTools').split(','), ['WebSearch', 'WebFetch', 'mcp__legacy-bridge', 'mcp__agy-bot']);
  assert.equal(JSON.parse(arg(plain, '--settings')).hooks.PreToolUse.length, 1);
  assert.match(arg(vast.buildArgs({ prompt: 'p', role: 'worker' }), '--append-system-prompt'), /project worker/);
  const withTelegram = createAgentRegistry({ HOME: home, TG_MCP_URL: 'https://tg.example.com:8765/mcp', TG_MCP_TOKEN: 'fake-remote-token-value' }).getExact('vast').buildArgs({ prompt: 'p' });
  assert.match(arg(withTelegram, '--disallowedTools'), /(^|,)mcp__orbit-telegram__tg_publish(,|$)/, 'posting needs the owner button, even when the remote account may publish');
  const withBrowser = createAgentRegistry({ HOME: home, BROWSER_MCP_URL: 'http://127.0.0.1:4000/browser/mcp' }).getExact('vast')
    .buildArgs({ prompt: 'p', settings: JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [] }] } }) });
  const hooks = JSON.parse(arg(withBrowser, '--settings')).hooks.PreToolUse;
  assert.equal(hooks.length, 2);
  assert.equal(hooks[1].matcher, 'mcp__orbit-browser__.*');
  assert.match(hooks[1].hooks[0].command, /vast-browser-guard\.mjs/);
  assert.match(arg(withBrowser, '--disallowedTools'), /browser_take_screenshot/);
});
