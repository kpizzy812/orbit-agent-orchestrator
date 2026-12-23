import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { validateArgs } from '../src/toolkit/mcp-lite.mjs';
import { htmlToMarkdown } from '../src/toolkit/html2md.mjs';
import { sliceAt, hardCap } from '../src/toolkit/limits.mjs';
import { createWorkspace } from '../src/toolkit/workspace.mjs';
import { httpGet, loadProxies, createProxyPool, redactProxy } from '../src/toolkit/net.mjs';
import { webSearch, pickProvider } from '../src/toolkit/search.mjs';
import { toolkitMcpServers } from '../src/toolkit/config.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tk-'));

test('open-model argument quirks are coerced, unknown and missing args are rejected clearly', () => {
  const schema = { properties: { q: { type: 'string' }, n: { type: 'integer', minimum: 1, maximum: 10 }, f: { type: 'boolean' } }, required: ['q'] };
  assert.deepEqual(validateArgs(schema, { q: 'x', n: '99', f: 'true' }), { q: 'x', n: 10, f: true });
  assert.throws(() => validateArgs(schema, {}), /Missing required argument: q/);
  assert.throws(() => validateArgs(schema, { q: 'x', bogus: 1 }), /Unknown argument: bogus\. Allowed: q, n, f/);
  assert.throws(() => validateArgs(schema, { q: 'x', n: 'abc' }), /must be a number/);
});

test('html becomes markdown without scripts and nav', () => {
  const { title, markdown } = htmlToMarkdown('<title>A &amp; B</title><body><nav>menu</nav><h1>Hi</h1><p>see <a href="/x">link</a></p><script>evil()</script><ul><li>one</li></ul></body>', 'https://example.com/p');
  assert.equal(title, 'A & B');
  assert.match(markdown, /# Hi/);
  assert.match(markdown, /\[link\]\(https:\/\/example\.com\/x\)/);
  assert.doesNotMatch(markdown, /menu|evil/);
});

test('long text is paged and hard-capped', () => {
  const text = Array.from({ length: 1000 }, (_, i) => `line ${i}`).join('\n');
  let pos = 0, pages = 0, total = '';
  while (pos !== null) { const { chunk, next } = sliceAt(text, pos, 1000); assert.ok(chunk.length <= 1000); total += chunk; pos = next; pages++; }
  assert.equal(total, text);
  assert.ok(pages > 5);
  assert.ok(hardCap('x'.repeat(50000), 12000).length < 12100);
});

test('workspace: own folder, no escape, call budget and deadline', () => {
  let now = 0;
  const ws = createWorkspace({ TOOLKIT_WORKDIR: tmp(), AGY_TASK_ID: 't1', TOOLKIT_MAX_CALLS: '2', TOOLKIT_TASK_TIMEOUT_MIN: '1' }, '/x', () => now);
  assert.ok(ws.dir.endsWith('/t1'));
  ws.save('sub/a.md', 'hello');
  assert.equal(ws.read('sub/a.md').text, 'hello');
  assert.throws(() => ws.save('../evil', 'x'), /escapes/);
  assert.throws(() => ws.save('/etc/x', 'x'), /relative/);
  ws.charge(); ws.charge();
  assert.throws(() => ws.charge(), /budget/);
  const ws2 = createWorkspace({ TOOLKIT_WORKDIR: tmp(), AGY_TASK_ID: 't2', TOOLKIT_TASK_TIMEOUT_MIN: '1' }, '/x', () => now);
  now = 61000;
  assert.throws(() => ws2.charge(), /time limit/);
});

test('proxy list: env + file, rotation, cooldown, credentials redacted', () => {
  const file = path.join(tmp(), 'p.txt');
  fs.writeFileSync(file, '# c\nsocks5://u:p@h3:1080\nbad line\n');
  const list = loadProxies({ TOOLKIT_PROXIES: 'http://h1:8080, https://h2:3128', TOOLKIT_PROXY_FILE: file });
  assert.deepEqual(list, ['http://h1:8080', 'https://h2:3128', 'socks5://u:p@h3:1080']);
  let t = 0;
  const pool = createProxyPool({ TOOLKIT_PROXIES: 'http://a:1,http://b:2' }, () => t);
  assert.equal(pool.next(), 'http://a:1');
  assert.equal(pool.next(), 'http://b:2');
  pool.markBad('http://a:1');
  assert.equal(pool.next(), 'http://b:2');
  assert.equal(pool.next(), 'http://b:2');
  assert.equal(redactProxy('socks5://u:p@h:1'), 'socks5://***@h:1');
  assert.equal(createProxyPool({}).next(), null);
});

test('with proxies configured a request never goes out directly', async () => {
  const pool = createProxyPool({ TOOLKIT_PROXIES: 'http://127.0.0.1:9' });
  pool.markBad('http://127.0.0.1:9');
  await assert.rejects(httpGet('http://127.0.0.1:9/direct', { pool }), /No working proxy/);
});

test('search: provider choice and normalized results (mocked backends)', async () => {
  assert.equal(pickProvider({}), 'searxng');
  assert.equal(pickProvider({ TAVILY_API_KEY: 'k' }), 'tavily');
  assert.equal(pickProvider({ TAVILY_API_KEY: 'k', BRAVE_API_KEY: 'b' }), 'brave');
  const seen = [];
  const get = async (url, o) => { seen.push({ url, o }); return { status: 200, body: JSON.stringify({ web: { results: [{ title: 'T', url: 'https://a.b', description: 'D' }] }, results: [{ title: 'S', url: 'https://c.d', content: 'C' }] }) }; };
  assert.equal((await webSearch('q w', { env: { BRAVE_API_KEY: 'b' }, get })).results[0].url, 'https://a.b');
  assert.equal(seen[0].o.headers['X-Subscription-Token'], 'b');
  assert.equal((await webSearch('q', { env: {}, get })).results[0].title, 'S');
  assert.match(seen[1].url, /127\.0\.0\.1:8888\/search\?q=q&format=json/);
});

test('toolkit config: secrets only as references; userbot and browser appear only when configured', () => {
  const base = toolkitMcpServers({ HOME: tmp(), BRAVE_API_KEY: 'secret-brave' });
  assert.deepEqual(Object.keys(base), ['orbit-toolkit']);
  assert.ok(!JSON.stringify(base).includes('secret-brave'));
  assert.equal(base['orbit-toolkit'].env.BRAVE_API_KEY, '${BRAVE_API_KEY}');
  const home = tmp(); const session = path.join(home, 's.enc'); fs.writeFileSync(session, 'x');
  const full = toolkitMcpServers({ HOME: home, TG_API_ID: '1', TG_API_HASH: 'hash-secret', TG_SESSION_KEY: 'key-secret', TG_SESSION_FILE: session, BROWSER_MCP_URL: 'http://127.0.0.1:4000/browser/mcp', BROWSER_MCP_TOKEN: 'tok' });
  assert.deepEqual(Object.keys(full), ['orbit-toolkit', 'orbit-telegram', 'orbit-browser']);
  assert.ok(!/hash-secret|key-secret|"tok"/.test(JSON.stringify(full)));
  assert.equal(full['orbit-telegram'].env.TG_ALLOW_WRITE, undefined);
  assert.deepEqual(toolkitMcpServers({ VAST_TOOLKIT: '0' }), {});
});

test('userbot on a separate host: remote config carries only a token reference; accounts file enables local mode', () => {
  const remote = toolkitMcpServers({ HOME: tmp(), TG_MCP_URL: 'https://tg.example.com:8765/mcp', TG_MCP_TOKEN: 'fake-remote-token-value' });
  assert.equal(remote['orbit-telegram'].type, 'http');
  assert.equal(remote['orbit-telegram'].headers.Authorization, 'Bearer ${TG_MCP_TOKEN}');
  assert.ok(!JSON.stringify(remote).includes('fake-remote-token-value'));
  const accounts = path.join(tmp(), 'accounts.json'); fs.writeFileSync(accounts, '{}');
  const local = toolkitMcpServers({ HOME: tmp(), TG_ACCOUNTS_FILE: accounts, TG_SESSION_KEY: 'k' });
  assert.equal(local['orbit-telegram'].command, 'python3');
  assert.equal(local['orbit-telegram'].env.TG_ACCOUNTS_FILE, '${TG_ACCOUNTS_FILE}');
  assert.equal(toolkitMcpServers({ HOME: tmp(), TG_ACCOUNTS_FILE: '/nope', TG_SESSION_KEY: 'k' })['orbit-telegram'], undefined);
});

test('MCP server end to end: lists tools, bad args give a readable error, big file comes back in capped pages', async () => {
  const dir = tmp();
  const child = spawn(process.execPath, ['src/toolkit/toolkit-mcp.mjs'], { env: { ...process.env, TOOLKIT_WORKDIR: dir, AGY_TASK_ID: 'e2e' }, stdio: ['pipe', 'pipe', 'inherit'] });
  const lines = []; let buf = ''; const waiters = [];
  child.stdout.on('data', (b) => { buf += b; let i; while ((i = buf.indexOf('\n')) >= 0) { lines.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); } waiters.splice(0).forEach((w) => w()); });
  const rpc = async (id, method, params) => { child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); while (!lines.some((l) => l.id === id)) await new Promise((r) => waiters.push(r)); return lines.find((l) => l.id === id).result; };
  try {
    const names = (await rpc(1, 'tools/list')).tools.map((t) => t.name);
    assert.deepEqual(names, ['web_search', 'web_fetch', 'task_file_save', 'task_file_read', 'task_file_list']);
    const bad = await rpc(2, 'tools/call', { name: 'web_fetch', arguments: { link: 'x' } });
    assert.equal(bad.isError, true);
    assert.match(bad.content[0].text, /Unknown argument: link/);
    await rpc(3, 'tools/call', { name: 'task_file_save', arguments: { path: 'big.txt', content: 'x'.repeat(20000) } });
    const page = await rpc(4, 'tools/call', { name: 'task_file_read', arguments: { path: 'big.txt', offset: '0' } });
    assert.ok(page.content[0].text.length < 6200);
    assert.match(page.content[0].text, /more: offset=6000 of 20000/);
    assert.ok(fs.existsSync(path.join(dir, 'e2e', 'big.txt')));
  } finally { child.kill(); }
});
