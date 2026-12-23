// Hosted gateway as a container: env validation, health endpoint, installer URL, image recipe, process lifecycle.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gatewayListen, publicGatewayUrl } from '../src/hosted/gateway-config.mjs';
import { createRunnerHub } from '../src/hosted/runner-hub.mjs';
import { createRunnerHandler } from '../src/hosted/runner-http.mjs';
import { appPath } from '../src/paths.mjs';

test('public gateway URL: https origin, trailing slash dropped, nothing a shell could interpret', () => {
  assert.equal(publicGatewayUrl(''), '');
  assert.equal(publicGatewayUrl(undefined), '');
  assert.equal(publicGatewayUrl(' https://orbit-gw.example.org/ '), 'https://orbit-gw.example.org');
  assert.equal(publicGatewayUrl('https://example.org/orbit/'), 'https://example.org/orbit');
  assert.equal(publicGatewayUrl('http://127.0.0.1:8791'), 'http://127.0.0.1:8791');
  for (const bad of ['http://example.org', 'ftp://example.org', 'example.org', 'https://u:p@example.org',
    'https://example.org/?a=1', 'https://example.org/#x', 'https://example.org/$(id)', 'https://example.org/a"b', 'https://example.org/a b'])
    assert.throws(() => publicGatewayUrl(bad), /RUNNER_PUBLIC_URL/, bad);
});

test('listen address: loopback by default, overridable for containers, port validated', () => {
  assert.deepEqual(gatewayListen({}), { host: '127.0.0.1', port: 8791 });
  assert.deepEqual(gatewayListen({ RUNNER_HOST: '0.0.0.0', RUNNER_PORT: '9000' }), { host: '0.0.0.0', port: 9000 });
  assert.throws(() => gatewayListen({ RUNNER_PORT: '70000' }), /RUNNER_PORT/);
  assert.throws(() => gatewayListen({ RUNNER_PORT: 'abc' }), /RUNNER_PORT/);
  assert.throws(() => gatewayListen({ RUNNER_HOST: 'a b' }), /RUNNER_HOST/);
});

const listen = async (t, handler) => {
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
};

test('/healthz answers without a token and reveals nothing', async (t) => {
  const url = await listen(t, createRunnerHandler(createRunnerHub()));
  const res = await fetch(`${url}/healthz`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  assert.equal((await fetch(`${url}/healthz`, { method: 'HEAD' })).status, 200);
  assert.equal((await fetch(`${url}/healthz`, { method: 'POST' })).status, 404);
});

test('install.sh carries the public URL from the environment and is valid sh', async (t) => {
  const publicUrl = publicGatewayUrl('https://orbit-gw.example.org/');
  const url = await listen(t, createRunnerHandler(createRunnerHub(), { publicUrl }));
  const sh = await (await fetch(`${url}/install.sh`)).text();
  assert.ok(!sh.includes('__GATEWAY__'));
  assert.match(sh, /^GATEWAY="https:\/\/orbit-gw\.example\.org"$/m);
  assert.ok(sh.includes('curl -fsSL https://orbit-gw.example.org/install.sh | ORBIT_ENROLL_CODE='));
  const dir = mkdtempSync(join(tmpdir(), 'orbit-sh-')); writeFileSync(join(dir, 'install.sh'), sh);
  execFileSync('sh', ['-n', join(dir, 'install.sh')]);
});

test('gateway image recipe copies existing files and checks the same health path', () => {
  const docker = readFileSync(appPath('deploy/Dockerfile.gateway'), 'utf8');
  const copies = [...docker.matchAll(/^COPY (?!--from)(\S+)/gm)].map((m) => m[1]).filter((p) => p !== '.');
  assert.ok(copies.length >= 4);
  for (const path of copies) assert.ok(existsSync(appPath(path)), path);
  assert.match(docker, /\/healthz/);
  assert.match(docker, /RUNNER_HOST=0\.0\.0\.0/);
  assert.match(docker, /RUNNER_DATA_DIR=\/data/);
  assert.match(docker, /^USER node$/m);
  const cmd = docker.match(/^CMD \["node", "([^"]+)"\]$/m);
  assert.ok(cmd && existsSync(appPath(cmd[1])));
  // Every variable the gateway reads is documented in the env example.
  const example = readFileSync(appPath('deploy/gateway-hosted.env.example'), 'utf8');
  const code = readFileSync(appPath('src/hosted/runner-gateway.mjs'), 'utf8') + readFileSync(appPath('src/hosted/gateway-config.mjs'), 'utf8');
  for (const name of new Set([...code.matchAll(/env\.([A-Z_]+)/g)].map((m) => m[1])).difference(new Set(['RUNNER_STORE'])))
    assert.match(example, new RegExp(`\\b${name}=`), name);
});

test('the image context lets in the published tree only: everything in it can be downloaded by anyone', () => {
  const rules = readFileSync(appPath('deploy/Dockerfile.gateway.dockerignore'), 'utf8').split('\n').filter((l) => l && !l.startsWith('#'));
  assert.equal(rules[0], '**');
  const denied = rules.filter((l) => !l.startsWith('!'));
  for (const line of readFileSync(appPath('.gitignore'), 'utf8').split('\n').filter((l) => l && !/^[!#]/.test(l))) {
    const name = line.replace(/\/$/, '');
    if (name === 'gateway.env') continue; // covered by *.env
    assert.ok(denied.includes(name === '.claude/worktrees' ? '**/.claude' : `**/${name}`), `${line} must stay out of the image`);
  }
  // Private patterns come after the allowlist, otherwise a re-included folder brings them back.
  assert.ok(rules.lastIndexOf('!test/') < rules.indexOf('**/*.pem'));
  for (const dir of ['src', 'runner', 'scripts', 'docs', 'deploy']) assert.ok(rules.includes(`!${dir}/`), dir);
});

test('the enrollment code never travels in process arguments', () => {
  const script = readFileSync(appPath('scripts/install-runner.sh'), 'utf8');
  const head = script.slice(0, script.indexOf('command -v node')).replace('__GATEWAY__', 'https://gw.invalid');
  const run = (args, env) => execFileSync('sh', ['-c', `${head}\nprintf %s "$ORBIT_ENROLL_CODE"`, 'install.sh', ...args], { env: { PATH: process.env.PATH, ...env }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  assert.equal(run([], { ORBIT_ENROLL_CODE: 'code-1' }), 'code-1');
  assert.equal(run(['code-2'], {}), 'code-2', 'older instructions still work');
  assert.throws(() => run([], {}));
  assert.match(readFileSync(appPath('src/hosted/hosted-bridge.mjs'), 'utf8'), /install\.sh \| ORBIT_ENROLL_CODE=\$\{enrollment\.code\} sh`/);
});

test('the anonymous app bundle download is streamed from disk', async (t) => {
  const bundle = join(mkdtempSync(join(tmpdir(), 'orbit-bundle-')), 'app.tar.gz');
  writeFileSync(bundle, Buffer.alloc(300_000, 7));
  const url = await listen(t, createRunnerHandler(createRunnerHub(), { appBundle: bundle }));
  const res = await fetch(`${url}/app.tar.gz`);
  assert.equal(res.headers.get('content-length'), '300000');
  assert.equal((await res.arrayBuffer()).byteLength, 300_000);
  const code = readFileSync(appPath('src/hosted/runner-http.mjs'), 'utf8');
  assert.doesNotMatch(code, /readFileSync\(appBundle\)/);
});

const freePort = async () => {
  const server = http.createServer(); await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address(); await new Promise((r) => server.close(r)); return port;
};
const start = (env) => {
  const child = spawn(process.execPath, [appPath('src/hosted/runner-gateway.mjs')], {
    env: { PATH: process.env.PATH, RUNNER_DATA_DIR: mkdtempSync(join(tmpdir(), 'orbit-gw-')), ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { out += d; });
  const exited = new Promise((r) => child.on('exit', (code, signal) => r({ code, signal, out })));
  return { child, exited, output: () => out };
};

test('gateway process refuses an unsafe public URL at startup', async () => {
  const { exited } = start({ RUNNER_PORT: String(await freePort()), RUNNER_PUBLIC_URL: 'http://gw.example.org' });
  const { code, out } = await exited;
  assert.notEqual(code, 0);
  assert.match(out, /RUNNER_PUBLIC_URL must start with https/);
});

test('gateway process serves health and the installer, then stops cleanly on SIGTERM', async () => {
  const port = await freePort();
  const gw = start({ RUNNER_PORT: String(port), RUNNER_HOST: '127.0.0.1', RUNNER_PUBLIC_URL: 'https://orbit-gw.example.org' });
  try {
    let ok = false;
    for (let i = 0; i < 100 && !ok; i++) {
      ok = await fetch(`http://127.0.0.1:${port}/healthz`).then((r) => r.ok, () => false);
      if (!ok) await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(ok, gw.output());
    assert.match(await (await fetch(`http://127.0.0.1:${port}/install.sh`)).text(), /GATEWAY="https:\/\/orbit-gw\.example\.org"/);
    assert.match(gw.output(), /runner\.mjs sha256 [0-9a-f]{64}/);
    assert.match(gw.output(), /BOT_TOKEN not set/);
    gw.child.kill('SIGTERM');
    const { code } = await gw.exited;
    assert.equal(code, 0);
  } finally { gw.child.kill('SIGKILL'); }
});
