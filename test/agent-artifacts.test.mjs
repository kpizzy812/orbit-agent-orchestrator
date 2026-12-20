import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { artifactReceipt, artifactScope, artifactTracker, deliverArtifacts, restrictArtifactScope } from '../src/bot/agent-artifacts.mjs';
import { withLocale } from '../src/i18n.mjs';

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-artifacts-')));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const project = path.join(root, 'project');
  const managedDir = path.join(root, 'worktrees');
  const workdir = path.join(managedDir, 'active');
  const sibling = path.join(managedDir, 'sibling');
  const dataDir = path.join(project, 'data');
  const sealed = path.join(project, 'sealed');
  for (const dir of [project, workdir, sibling, dataDir, sealed]) fs.mkdirSync(dir, { recursive: true });
  for (const dir of [workdir, sibling]) fs.writeFileSync(path.join(dir, '.git'), `gitdir: ${project}/.git/worktrees/${path.basename(dir)}\n`);
  const file = (dir, name = 'report.txt') => { const p = path.join(dir, name); fs.writeFileSync(p, name); return p; };
  const scope = artifactScope(project, workdir, { managedDir, dataDir, blockedDirs: [sealed], register: (_base, candidate) => candidate });
  return { root, project, workdir, sibling, dataDir, sealed, file, scope };
}

const ack = id => ({ ok: true, result: { message_id: id } });

// A false claim is shown next to a zero bot receipt, without relying on a keyword heuristic.
test('artifact receipts are independent from what the model says', () => withLocale('en', () => {
  assert.match(artifactReceipt(artifactTracker()), /0 confirmed/);
}));

test('only the project and the session registered worktree can supply artifacts', async (t) => {
  const { root, project, workdir, sibling, dataDir, sealed, file, scope } = fixture(t);
  const mainFile = file(project);
  const activeFile = file(workdir, 'preview.png');
  const siblingFile = file(sibling);
  const outsideFile = file(root);
  const worktreeAlias = path.join(workdir, 'alias.txt');
  const privateAlias = path.join(project, 'alias.txt');
  fs.symlinkSync(siblingFile, worktreeAlias);
  fs.symlinkSync(file(dataDir, 'state.json'), privateAlias);
  const hardlink = path.join(workdir, 'link.txt');
  fs.linkSync(outsideFile, hardlink);
  const paths = [mainFile, activeFile, siblingFile, outsideFile, worktreeAlias, privateAlias,
    file(workdir, '.env'), hardlink, file(sealed), path.join(workdir, '.git')];
  const uploaded = [];
  const tracker = artifactTracker();
  const result = await deliverArtifacts(paths.map(path => ({ path })), scope, tracker, async f => {
    uploaded.push([f.name, f.bytes.toString(), f.photo]);
    return ack(uploaded.length);
  });
  assert.equal(result.status, 'partial');
  assert.deepEqual(result.sent, [{ index: 0, name: 'report.txt', messageId: 1 }, { index: 1, name: 'preview.png', messageId: 2 }]);
  assert.equal(result.failed.length, 8);
  assert.ok(result.failed.every(f => f.status === 'rejected'));
  assert.deepEqual(uploaded, [['report.txt', 'report.txt', false], ['preview.png', 'preview.png', true]]);
  assert.match(withLocale('en', () => artifactReceipt(tracker)), /2 confirmed, 8 unsuccessful/);

  const notRegistered = artifactScope(project, workdir);
  const rejected = await deliverArtifacts([{ path: activeFile }], notRegistered, artifactTracker(), () => assert.fail('upload must not be reached'));
  assert.equal(rejected.status, 'failed');
});

test('an artifact route cannot be redirected by a checkout alias, and can be restricted when privacy changes', async (t) => {
  const { root, project, workdir, file } = fixture(t);
  const scope = artifactScope(project, workdir, { projectsDir: root, register: (_base, candidate) => candidate });
  const source = file(project);
  const alias = path.join(root, 'other-project');
  fs.symlinkSync(project, alias);
  const redirect = artifactScope(alias, workdir, { projectsDir: root, register: (_base, candidate) => candidate });
  for (const candidate of [redirect, restrictArtifactScope(scope, [project])]) {
    const result = await deliverArtifacts([{ path: source }], candidate, artifactTracker(), () => assert.fail('upload must not be reached'));
    assert.equal(result.status, 'failed');
  }
  const result = await deliverArtifacts([{ path: source }], scope, artifactTracker(), async () => ack(10));
  assert.equal(result.status, 'delivered');
});

test('an upload without a Telegram message ID is never reported delivered', async (t) => {
  const { workdir, file, scope } = fixture(t);
  const source = file(workdir);
  const tracker = artifactTracker();
  const result = await deliverArtifacts(Array.from({ length: 4 }, () => ({ path: source })), scope, tracker,
    async () => { switch (tracker.unconfirmed) {
      case 0: return { ok: true };
      case 1: throw Error('socket disconnected');
      case 2: return { ok: false };
      default: return ack(42);
    } });
  assert.equal(result.status, 'partial');
  assert.deepEqual(result.failed.map(f => f.status), ['unconfirmed', 'unconfirmed', 'rejected']);
  assert.equal(result.sent[0].messageId, 42);
  assert.equal(tracker.confirmed.size, 1);
});

test('MCP and CLI forward worktree paths and expose partial delivery with receipts', async (t) => {
  const { root, project, workdir, file, scope } = fixture(t);
  const server = net.createServer({ allowHalfOpen: true }, conn => {
    let input = '';
    conn.setEncoding('utf8');
    conn.on('data', chunk => input += chunk);
    conn.on('end', async () => {
      const { token, files } = JSON.parse(input);
      assert.equal(token, 'test-route');
      const report = await deliverArtifacts(files, scope, artifactTracker(), async () => ack(123));
      conn.end(JSON.stringify({ ok: true, ...report }));
    });
  });
  const socket = path.join(root, 'files.sock');
  server.listen(socket);
  await once(server, 'listening');
  t.after(() => server.close());
  const files = [{ path: file(workdir) }, { path: file(workdir, '.env') }];
  const run = async (script, request) => {
    const child = spawn(process.execPath, [script], {
      env: { ...process.env, AGY_AGENT_BRIDGE_DEPTH: '0', AGY_CODEX_BRIDGE_ENABLED: '0', PROJECTS_DIR: project, AGY_FILE_SOCKET: socket, AGY_FILE_TOKEN: 'test-route' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    t.after(() => { if (child.exitCode == null) child.kill(); });
    const closed = once(child, 'close');
    child.stdin.end(JSON.stringify(request) + '\n');
    let output = '';
    for await (const chunk of child.stdout.setEncoding('utf8')) output += chunk;
    const [exit] = await closed;
    return { exit, output: JSON.parse(output) };
  };
  const { output: { result } } = await run('scripts/agent-bridge.mjs', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'send_files', arguments: { files } } });
  assert.equal(result.isError, true);
  const cli = await run('scripts/orchestra-call.mjs', { action: 'send_files', files });
  assert.equal(cli.exit, 1);
  for (const report of [JSON.parse(result.content[0].text), cli.output]) {
    assert.equal(report.status, 'partial');
    assert.equal(report.sent[0].messageId, 123);
    assert.equal(report.failed[0].status, 'rejected');
  }
});
