// Regression tests for the pre-publication security audit. Each test names the attack it blocks.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { authorizeWorkerRequest } from '../src/gateway/gateway-policy.mjs';
import { createTmaServer } from '../src/miniapp/tma-server.mjs';
import { inline } from '../src/miniapp/web/markdown.js';
import { createRunnerHub } from '../src/hosted/runner-hub.mjs';
import { createRunnerHandler } from '../src/hosted/runner-http.mjs';
import { createHostedBridge } from '../src/hosted/hosted-bridge.mjs';
import { AGENT_CMDS, enroll } from '../runner/orbit-runner.mjs';
import { createAgentRegistry, promptArg } from '../src/agents/agents.mjs';

const startTma = async (t, api = {}, botToken = 'test') => {
  const server = createTmaServer({ botToken, ownerId: 7, webDir: 'src/miniapp/web', api });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
};

const listen = async (t, handler) => {
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
};
function sign(user, token) {
  const p = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify(user), query_id: 'q' });
  const check = [...p.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(token).digest();
  p.set('hash', createHmac('sha256', secret).update(check).digest('hex'));
  return p.toString();
}


test('a worker or runner cannot quote another chat through reply_parameters', () => {
  const ok = (payload) => authorizeWorkerRequest(5, 'sendMessage', payload, new Set(), new Set(), new Set());
  assert.equal(ok({ chat_id: 5, text: 'x', reply_parameters: { message_id: 3 } }), true);
  assert.equal(ok({ chat_id: 5, text: 'x', reply_parameters: { message_id: 3, chat_id: 5 } }), true);
  assert.equal(ok({ chat_id: 5, text: 'x', reply_parameters: { message_id: 3, chat_id: 6 } }), false);
  assert.equal(ok({ chat_id: 5, text: 'x', reply_parameters: { message_id: 3, chat_id: '5' } }), false);
  assert.equal(ok({ chat_id: 5, text: 'x', reply_parameters: { message_id: 3, chat_id: '@test_channel' } }), false);
  assert.equal(ok({ chat_id: 5, text: 'x', reply_parameters: 'bad' }), false);
  assert.equal(ok({ chat_id: 5, text: 'x', reply_parameters: [] }), false);
  // An admin worker that may write to a group still cannot quote a third chat from there.
  const admin = (payload) => authorizeWorkerRequest(5, 'sendMessage', payload, new Set(), new Set(), new Set(), new Set([-100]));
  assert.equal(admin({ chat_id: -100, text: 'x', reply_parameters: { message_id: 3, chat_id: -100 } }), true);
  assert.equal(admin({ chat_id: -100, text: 'x', reply_parameters: { message_id: 3, chat_id: 5 } }), false);
});

test('a malformed %-escape is a 400, not a crash of the whole bot', async (t) => {
  const base = await startTma(t);
  assert.equal((await fetch(`${base}/%ff`)).status, 400);
  assert.equal((await fetch(`${base}/%E0%A4%A`)).status, 400);
  assert.equal((await fetch(`${base}/index.html`)).status, 200);
});

test('internal Mini App errors are not leaked to the client; deliberate API errors are', async (t) => {
  const token = '123:TEST';
  const base = await startTma(t, {
    snapshot: () => { throw new Error('ENOENT: open secret.json; git fatal'); },
    send: () => { throw Object.assign(new Error('Agent busy'), { status: 409 }); },
  }, token);
  const headers = { authorization: `tma ${sign({ id: 7 }, token)}` };
  const internal = await fetch(`${base}/api/state`, { headers });
  assert.equal(internal.status, 500);
  assert.deepEqual(await internal.json(), { error: 'internal error' });
  const deliberate = await fetch(`${base}/api/send`, { method: 'POST', headers, body: '{"text":"hi"}' });
  assert.equal(deliberate.status, 409);
  assert.deepEqual(await deliberate.json(), { error: 'Agent busy' });
});

test('agent markdown cannot inject attributes into generated links', () => {
  const html = inline('[x](https://evil.example/(https://e/x/style=position:fixed;inset:0;a:b//)');
  // The payload may stay inside the quoted href; it must never become an attribute of its own.
  assert.doesNotMatch(html.replace(/href="[^"]*"/g, 'href=""'), /style=/);
  assert.equal((html.match(/<a /g) || []).length, (html.match(/<\/a>/g) || []).length);
  for (const anchor of html.match(/<a [^>]*>/g) || []) assert.match(anchor, /^<a href="[^"<>]*" target="_blank" rel="noopener noreferrer">$/);
  assert.match(inline('see https://example.org/a_b_c and **bold**'), /<a href="https:\/\/example\.org\/a_b_c"[^>]*>https:\/\/example\.org\/a_b_c<\/a> and <strong>bold<\/strong>/);
  assert.match(inline('[docs](https://example.org/x) and `code`'), /<a href="https:\/\/example\.org\/x"[^>]*>docs<\/a> and <code>code<\/code>/);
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
  const evil = '-c sandbox_mode="danger-full-access"';
  for (const id of ['agy', 'claude', 'codex', 'gemini']) {
    const args = registry.get(id)?.buildArgs({ prompt: evil });
    if (args) { assert.ok(!args.includes(evil), id); assert.ok(args.includes(` ${evil}`), id); }
  }
  // Ordinary prompts are passed through unchanged.
  assert.ok(registry.get('claude').buildArgs({ prompt: 'hello' }).includes('hello'));
});

test('forwarded text never acts as a command in the bot, the gateway or hosted mode', async () => {
  const bot = readFileSync(new URL('../src/bot/bot.mjs', import.meta.url), 'utf8');
  const handler = bot.slice(bot.indexOf('async function handleMessage(msg)'));
  const guard = handler.indexOf('if (isForwarded(msg) || msg.via_bot)');
  assert.ok(guard > 0, 'forward guard present');
  for (const marker of ["cmd === '/stop'", "rawText.startsWith('!')", "cmd === '/sh'", "cmd === '/batch'"]) {
    const at = handler.indexOf(marker);
    if (at >= 0) assert.ok(guard < at, `guard runs before ${marker}`);
  }
  const gateway = readFileSync(new URL('../src/gateway/gateway.mjs', import.meta.url), 'utf8');
  assert.match(gateway, /privateChat && !forwardedMessage\(message\) &&[^\n]*\/invite/);
  const fm = gateway.match(/const forwardedMessage = [^\n]+/)?.[0];
  assert.ok(fm, 'forwardedMessage helper present');
  const forwardedMessage = new Function(`${fm}; return forwardedMessage;`)();
  assert.equal(forwardedMessage({ text: '/invite 123456' }), false);
  for (const extra of [{ forward_origin: { type: 'hidden_user' } }, { forward_date: 1 }, { forward_from: { id: 1 } },
    { forward_from_chat: { id: -1 } }, { forward_sender_name: 'x' }, { via_bot: { id: 1 } }]) {
    assert.equal(forwardedMessage({ text: '/invite 123456', ...extra }), true, JSON.stringify(extra));
  }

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
  // The check is wired into the send_files path before the file is accepted.
  const resolveAt = bot.indexOf('const resolved = fs.realpathSync(f.path);');
  const guardAt = bot.indexOf('if (secretLookingFile(resolved))');
  assert.ok(resolveAt > 0 && guardAt > resolveAt && guardAt - resolveAt < 400, 'send_files calls secretLookingFile');
});
