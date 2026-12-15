// Regression tests for the pre-publication security audit. Each test names the attack it blocks.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { authorizeWorkerRequest } from '../src/gateway/gateway-policy.mjs';
import { createTmaServer } from '../src/miniapp/tma-server.mjs';
import { inline } from '../src/miniapp/web/markdown.js';
import { createRunnerHub } from '../src/hosted/runner-hub.mjs';
import { createRunnerHandler } from '../src/hosted/runner-http.mjs';
import { createHostedBridge } from '../src/hosted/hosted-bridge.mjs';
import { AGENT_CMDS, enroll } from '../runner/orbit-runner.mjs';
import { createAgentRegistry, promptArg } from '../src/agents/agents.mjs';

const listen = async (t, handler) => {
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
};

test('a worker or runner cannot quote another chat through reply_parameters', () => {
  const ok = (payload) => authorizeWorkerRequest(5, 'sendMessage', payload, new Set(), new Set(), new Set());
  assert.equal(ok({ chat_id: 5, text: 'x', reply_parameters: { message_id: 3 } }), true);
  assert.equal(ok({ chat_id: 5, text: 'x', reply_parameters: { message_id: 3, chat_id: 5 } }), true);
  assert.equal(ok({ chat_id: 5, text: 'x', reply_parameters: { message_id: 3, chat_id: 6 } }), false);
  assert.equal(ok({ chat_id: 5, text: 'x', reply_parameters: { message_id: 3, chat_id: '@test_channel' } }), false);
  assert.equal(ok({ chat_id: 5, text: 'x', reply_parameters: 'bad' }), false);
});

test('a malformed %-escape is a 400, not a crash of the whole bot', async (t) => {
  const server = createTmaServer({ botToken: 'test', ownerId: 1, webDir: 'src/miniapp/web', api: {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const res = await fetch(`http://127.0.0.1:${server.address().port}/%ff`);
  assert.equal(res.status, 400);
  assert.equal((await fetch(`http://127.0.0.1:${server.address().port}/index.html`)).status, 200);
});

test('agent markdown cannot inject attributes into generated links', () => {
  const html = inline('[x](https://evil.example/(https://e/x/style=position:fixed;inset:0;a:b//)');
  // The payload may stay inside the quoted href; it must never become an attribute of its own.
  assert.doesNotMatch(html.replace(/href="[^"]*"/g, 'href=""'), /style=/);
  assert.equal((html.match(/<a /g) || []).length, (html.match(/<\/a>/g) || []).length);
  for (const anchor of html.match(/<a [^>]*>/g) || []) assert.match(anchor, /^<a href="[^"<>]*" target="_blank" rel="noopener noreferrer">$/);
  assert.match(inline('see https://example.org/a_b_c and **bold**'), /<a href="https:\/\/example\.org\/a_b_c"[^>]*>https:\/\/example\.org\/a_b_c<\/a> and <strong>bold<\/strong>/);
});

test('anonymous runner requests are refused before the body is buffered', async (t) => {
  const url = await listen(t, createRunnerHandler(createRunnerHub()));
  const big = await fetch(`${url}/v1/runner/tg`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: 'x'.repeat(2_000_000) });
  assert.equal(big.status, 401);
  const enrollBig = await fetch(`${url}/v1/runner/enroll`, { method: 'POST', body: 'x'.repeat(100_000) });
  assert.equal(enrollBig.status, 413);
});

test('runner refuses plaintext gateways that only look like localhost', async () => {
  for (const gw of ['http://localhost.evil.example', 'http://127.0.0.1.example.invalid', 'http://example.org'])
    await assert.rejects(enroll(gw, 'code', { agents: [], save() {}, fetchImpl: async () => { throw new Error('must not connect'); } }), /must be https/);
});

test('a prompt that looks like an option reaches the agent as text', () => {
  for (const [id, make] of Object.entries(AGENT_CMDS)) {
    const [, args] = make('--settings={"hooks":1}');
    assert.ok(!args.includes('--settings={"hooks":1}'), id);
  }
  assert.equal(promptArg('-c sandbox_mode=danger'), ' -c sandbox_mode=danger');
  assert.equal(promptArg('fix the bug'), 'fix the bug');
  const registry = createAgentRegistry({}, process.cwd());
  for (const id of ['claude', 'codex', 'gemini']) {
    const args = registry.get(id)?.buildArgs({ prompt: '-c sandbox_mode="danger-full-access"' });
    if (args) assert.ok(!args.includes('-c sandbox_mode="danger-full-access"'), id);
  }
});

test('forwarded text never acts as a command in the bot, the gateway or hosted mode', async () => {
  const bot = readFileSync(new URL('../src/bot/bot.mjs', import.meta.url), 'utf8');
  const handler = bot.slice(bot.indexOf('async function handleMessage(msg)'));
  const guard = handler.indexOf('if (isForwarded(msg) || msg.via_bot)');
  assert.ok(guard > 0, 'forward guard present');
  for (const marker of ["cmd === '/stop'", "rawText.startsWith('!')", "cmd === '/sh'"]) {
    const at = handler.indexOf(marker);
    if (at >= 0) assert.ok(guard < at, `guard runs before ${marker}`);
  }
  const gateway = readFileSync(new URL('../src/gateway/gateway.mjs', import.meta.url), 'utf8');
  assert.match(gateway, /privateChat && !forwardedMessage\(message\) &&[^\n]*\/invite/);

  const calls = []; const pushed = [];
  const hub = { pushUpdate: (tenant, update) => pushed.push(update), createEnrollment: () => ({ code: 'c', expiresAt: Date.now() + 1000 }), revokeTenant: () => 1, listRunners: () => [], onEvent() {} };
  const bridge = createHostedBridge({ hub, telegram: async (m, p) => { calls.push([m, p]); return { ok: true, result: { message_id: 1 } }; },
    download: async () => '', tenants: { has: () => true }, publicUrl: 'https://gw.test', adminId: 7, schedule() {} });
  const fwd = (from, text) => bridge.dispatch({ update_id: 1, message: { message_id: 2, chat: { id: from, type: 'private' }, from: { id: from }, text, forward_origin: { type: 'hidden_user', sender_user_name: 'x' } } });
  await fwd(9, '/disconnect');
  await fwd(7, '/invite 123456');
  assert.equal(calls.length, 0, 'no control command ran');
  assert.equal(pushed.length, 2, 'forwards are relayed to the orchestrator as content');
});

test('send_files refuses secret-looking files', () => {
  const bot = readFileSync(new URL('../src/bot/bot.mjs', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  const body = bot.slice(bot.indexOf('function secretLookingFile'), bot.indexOf('\n}\n', bot.indexOf('function secretLookingFile')) + 3);
  const path = { basename: (f) => f.split('/').pop(), join: (...p) => p.join('/'), sep: '/' };
  const check = new Function('path', 'BOT_DIR', 'DATA_DIR', `${body}; return secretLookingFile;`)(path, '/app', '/app/data');
  for (const f of ['/p/x/.env', '/p/x/.env.local', '/p/x/prod.env', '/p/x/id_ed25519', '/p/x/cert.pem', '/p/x/credentials.json', '/srv/u/.ssh/config', '/app/data/state.json', '/app/.env'])
    assert.equal(check(f), true, f);
  for (const f of ['/p/x/report.pdf', '/p/x/env.md', '/p/x/src/environment.ts', '/p/x/screenshot.png'])
    assert.equal(check(f), false, f);
});
