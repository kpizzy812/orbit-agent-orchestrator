import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const bridge = fileURLToPath(new URL('../scripts/agent-bridge.mjs', import.meta.url));

function request(env) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-codex-bridge-'));
  try {
    const projects = path.join(home, 'projects');
    const claude = path.join(home, 'claude');
    fs.mkdirSync(projects);
    fs.writeFileSync(claude, `#!/bin/sh\nprintf '%s\\n' '{"loggedIn":${env.loggedIn ? 'true' : 'false'}}'\n`, { mode: 0o700 });
    const calls = [
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      ...((env.enabled === '1' && env.loggedIn) ? [] : [
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'ask_agent', arguments: { agent: 'codex', prompt: 'test', workdir: projects } } },
        { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'generate_image', arguments: { prompt: 'test', output: path.join(projects, 'out.png'), workdir: projects } } },
      ]),
    ];
    const result = spawnSync(process.execPath, [bridge], {
      input: calls.map((call) => JSON.stringify(call)).join('\n') + '\n',
      encoding: 'utf8', timeout: 5000,
      env: { HOME: home, PROJECTS_DIR: projects, CLAUDE_BIN: claude, PATH: process.env.PATH,
        ...(env.enabled == null ? {} : { AGY_CODEX_BRIDGE_ENABLED: env.enabled }) },
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim().split('\n').map((line) => JSON.parse(line)).sort((a, b) => a.id - b.id);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

test('Codex tools are hidden and direct calls rejected until explicitly enabled', () => {
  for (const enabled of [undefined, '0']) {
    const [list, ask, image] = request({ enabled, loggedIn: true });
    assert.deepEqual(list.result.tools.find((tool) => tool.name === 'ask_agent').inputSchema.properties.agent.enum, ['agy', 'claude']);
    assert.deepEqual(list.result.tools.find((tool) => tool.name === 'watch_deployment').inputSchema.required, ['kind', 'target', 'prompt']);
    assert.equal(list.result.tools.some((tool) => tool.name === 'generate_image'), false);
    assert.equal(ask.result.isError, true);
    assert.equal(image.result.isError, true);
  }
});

test('Codex stays disabled even after opt-in when Claude Code is not authenticated', () => {
  const [list, ask, image] = request({ enabled: '1', loggedIn: false });
  assert.equal(list.result.tools.some((tool) => tool.name === 'generate_image'), false);
  assert.equal(ask.result.isError, true);
  assert.equal(image.result.isError, true);
});

test('authenticated Claude Code exposes Codex tools only after opt-in', () => {
  const [list] = request({ enabled: '1', loggedIn: true });
  assert.ok(list.result.tools.some((tool) => tool.name === 'generate_image'));
  assert.ok(list.result.tools.find((tool) => tool.name === 'ask_agent').inputSchema.properties.agent.enum.includes('codex'));
});
