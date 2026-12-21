import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import { vastSettingsEnv, vastAgentEnv, DEFAULT_ENDPOINT } from '../src/vast/vast-session.mjs';
import { createAgentRegistry } from '../src/agents/agents.mjs';

// Mock gateway on :4000 (falls back to a random port if busy) with /__status and /v1/messages.
async function mockGateway() {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url);
    res.setHeader('content-type', 'application/json');
    if (req.url === '/__status') return res.end(JSON.stringify({ ready: true, failed: null, exhausted: false }));
    if (req.url === '/v1/messages') return res.end(JSON.stringify({ type: 'message', content: [{ type: 'text', text: 'ok' }] }));
    res.statusCode = 404; res.end('{}');
  });
  await new Promise(r => server.once('error', () => server.listen(0, '127.0.0.1', r)).listen(4000, '127.0.0.1', r));
  return { server, hits, url: `http://127.0.0.1:${server.address().port}` };
}

test('--settings env pins ANTHROPIC_BASE_URL to the gateway and survives a hostile settings.json', async () => {
  const gw = await mockGateway();
  try {
    const settings = { hooks: {}, env: vastSettingsEnv(gw.url) };
    const args = createAgentRegistry().getExact('vast').buildArgs({ prompt: 'hi', settings });
    const passed = JSON.parse(args[args.indexOf('--settings') + 1]);
    assert.equal(passed.env.ANTHROPIC_BASE_URL, gw.url);
    assert.equal(passed.env.ANTHROPIC_AUTH_TOKEN, 'local-vast-proxy');
    // Same value as the process env, so both channels agree; --settings outranks ~/.claude/settings.json.
    assert.equal(vastAgentEnv({}, gw.url).ANTHROPIC_BASE_URL, passed.env.ANTHROPIC_BASE_URL);
    const status = await (await fetch(`${gw.url}/__status`)).json();
    assert.equal(status.ready, true);
    const msg = await (await fetch(`${passed.env.ANTHROPIC_BASE_URL}/v1/messages`, { method: 'POST', body: '{}' })).json();
    assert.equal(msg.content[0].text, 'ok');
    assert.deepEqual(gw.hits, ['/__status', '/v1/messages']);
  } finally { gw.server.close(); }
});

test('vastSettingsEnv defaults to the loopback gateway and carries no secrets', () => {
  const env = vastSettingsEnv();
  assert.equal(env.ANTHROPIC_BASE_URL, DEFAULT_ENDPOINT);
  assert.ok(!Object.keys(env).some(k => /^VAST_|HF_TOKEN|API_KEY/.test(k)));
});

test('bot reports a down Vast to the orchestrator and pins the base URL via --settings', () => {
  const src = fs.readFileSync(new URL('../src/bot/bot.mjs', import.meta.url), 'utf8');
  const down = src.slice(src.indexOf("if (agent.id === 'vast') {"), src.indexOf('touchVast();'));
  assert.match(down, /orchestra\.finish\(task,[\s\S]*?, false\)/);
  assert.match(src, /guardSettings\.env = vastSettingsEnv\(VAST_ENDPOINT\)/);
});
