import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createRunnerHub } from '../src/hosted/runner-hub.mjs';
import { createRunnerHandler } from '../src/hosted/runner-http.mjs';
import { createOrchestratorHost, runJob, runLoop, resolveProject, enroll } from '../runner/orbit-runner.mjs';

function setup(opts) {
  const hub = createRunnerHub(opts);
  const enrollFor = (tenant, agents = ['claude']) => hub.enroll(hub.createEnrollment(tenant).code, { name: 'v', agents });
  return { hub, enrollFor };
}

test('jobs route only to the submitting tenant\'s runner', () => {
  const { hub, enrollFor } = setup();
  const a = enrollFor('A'); const b = enrollFor('B');
  assert.throws(() => hub.submitJob('A', { agent: 'claude', project: 'p', prompt: 'x', runnerId: b.runnerId }), { code: 'not_found' });
  assert.throws(() => hub.submitJob('C', { agent: 'claude', project: 'p', prompt: 'x' }), { code: 'no_runner' });
  const id = hub.submitJob('A', { agent: 'claude', project: 'p', prompt: 'x' });
  assert.equal(hub.getJob('A', id).runnerId, a.runnerId);
  assert.throws(() => hub.getJob('B', id), { code: 'not_found' });
  assert.throws(() => hub.cancelJob('B', id), { code: 'not_found' });
});

test('runner B can neither poll nor report tenant A jobs', async () => {
  const { hub, enrollFor } = setup();
  const a = enrollFor('A'); const b = enrollFor('B');
  const id = hub.submitJob('A', { agent: 'claude', project: 'p', prompt: 'secret' });
  assert.deepEqual(await hub.poll(b.token, { waitMs: 0 }), {});
  assert.throws(() => hub.report(b.token, id, [{ seq: 0, text: 'x' }], { exitCode: 0 }), { code: 'not_found' });
  const got = await hub.poll(a.token, { waitMs: 0 });
  assert.equal(got.job.prompt, 'secret');
});

test('enrollment code is single use, expires, and token is stored hashed', () => {
  let t = 1000; const saved = [];
  const hub = createRunnerHub({ now: () => t, persist: { save: (r) => saved.push(r) } });
  const { code } = hub.createEnrollment('A');
  const r = hub.enroll(code, {});
  assert.throws(() => hub.enroll(code, {}), { code: 'unauthorized' });
  assert.ok(!JSON.stringify(saved).includes(r.token));
  const e2 = hub.createEnrollment('A'); t += 16 * 60_000;
  assert.throws(() => hub.enroll(e2.code, {}), { code: 'unauthorized' });
});

test('revoked token is rejected, running job is lost, queued job cancelled', async () => {
  const { hub, enrollFor } = setup();
  const a = enrollFor('A');
  const j1 = hub.submitJob('A', { agent: 'claude', project: 'p', prompt: 'x' });
  await hub.poll(a.token, { waitMs: 0 });
  const j2 = hub.submitJob('A', { agent: 'claude', project: 'p', prompt: 'y' });
  hub.revoke('A', a.runnerId);
  assert.equal(hub.getJob('A', j1).state, 'lost');
  assert.equal(hub.getJob('A', j2).state, 'cancelled');
  await assert.rejects(hub.poll(a.token, { waitMs: 0 }), { code: 'revoked' });
  assert.throws(() => hub.report(a.token, j1, [], null), { code: 'revoked' });
  assert.throws(() => hub.revoke('B', a.runnerId), { code: 'not_found' });
});

test('long poll is woken by a new job and by revocation', async () => {
  const { hub, enrollFor } = setup();
  const a = enrollFor('A');
  const p = hub.poll(a.token, { waitMs: 5000 });
  hub.submitJob('A', { agent: 'claude', project: 'p', prompt: 'x' });
  assert.equal((await p).job.prompt, 'x');
  const p2 = hub.poll(a.token, { waitMs: 5000 });
  hub.revoke('A', a.runnerId);
  await assert.rejects(p2, { code: 'revoked' });
});

test('lost connection: running job is lost after grace, resumes if runner returns', async () => {
  let t = 0;
  const { hub, enrollFor } = setup({ now: () => t });
  const a = enrollFor('A');
  const id = hub.submitJob('A', { agent: 'claude', project: 'p', prompt: 'x' });
  await hub.poll(a.token, { waitMs: 0 });
  t += 60_000; hub.sweep();
  assert.equal(hub.getJob('A', id).state, 'running');           // within grace
  hub.heartbeat(a.token);
  hub.report(a.token, id, [{ seq: 0, text: 'hi' }], { exitCode: 0 });
  assert.equal(hub.getJob('A', id).state, 'done');
  const id2 = hub.submitJob('A', { agent: 'claude', project: 'p', prompt: 'y' });
  await hub.poll(a.token, { waitMs: 0 });
  t += 6 * 60_000; hub.sweep();
  assert.equal(hub.getJob('A', id2).state, 'lost');
});

test('event batches are idempotent and ordered', async () => {
  const { hub, enrollFor } = setup();
  const a = enrollFor('A');
  const id = hub.submitJob('A', { agent: 'claude', project: 'p', prompt: 'x' });
  await hub.poll(a.token, { waitMs: 0 });
  const ev = [{ seq: 0, text: 'a' }, { seq: 1, text: 'b' }];
  hub.report(a.token, id, ev); const ack = hub.report(a.token, id, ev);
  assert.equal(ack.ack, 2);
  hub.report(a.token, id, [{ seq: 5, text: 'gap' }]);
  assert.deepEqual(hub.getJob('A', id).events.map((e) => e.text), ['a', 'b']);
});

test('limits: queue, runners, prompt, agent, project name', () => {
  const { hub, enrollFor } = setup({ limits: { queuedPerTenant: 1, runnersPerTenant: 1 } });
  enrollFor('A');
  assert.throws(() => hub.createEnrollment('A'), { code: 'limit' });
  hub.submitJob('A', { agent: 'claude', project: 'p', prompt: 'x' });
  assert.throws(() => hub.submitJob('A', { agent: 'claude', project: 'p', prompt: 'x' }), { code: 'limit' });
  for (const bad of [{ agent: 'rm', project: 'p', prompt: 'x' }, { agent: 'claude', project: '../x', prompt: 'x' }, { agent: 'claude', project: 'p', prompt: '' }]) {
    assert.throws(() => hub.submitJob('A', bad), { code: 'invalid' });
  }
});

test('resolveProject blocks traversal and symlink escape', () => {
  const root = mkdtempSync(join(tmpdir(), 'orb-')); const out = mkdtempSync(join(tmpdir(), 'out-'));
  mkdirSync(join(root, 'ok')); symlinkSync(out, join(root, 'evil'));
  assert.ok(resolveProject(root, 'ok').endsWith('/ok'));
  assert.throws(() => resolveProject(root, 'evil'), /outside/);
  assert.throws(() => resolveProject(root, '../x'), /bad project/);
});

test('hosted inbox: a surviving runner can acknowledge across gateway restarts', async () => {
  let saved = [];
  const persist = { load: () => structuredClone(saved), save: rows => { saved = structuredClone(rows); } };
  const { hub, enrollFor } = setup({ persist });
  const { token } = enrollFor('A');
  const status = { orchestrator: { state: 'running' } };
  hub.heartbeat(token, status);
  const { seq: ack } = hub.pushUpdate('A', { text: 'first message' });
  assert.ok(!JSON.stringify(saved).includes('first message'));
  const restarted = createRunnerHub({ persist });
  restarted.heartbeat(token, status);
  restarted.pushUpdate('A', { text: 'second message' });
  const { updates } = await restarted.poll(token, { ack, waitMs: 0 });
  assert.deepEqual(updates?.map(u => u.update.text), ['second message']);
  assert.ok(updates[0].seq > ack);
  assert.deepEqual(await restarted.poll(token, { ack: updates[0].seq, waitMs: 0 }), {});
});

test('hosted inbox: failed sequence reservation leaves no update or unreserved number', async () => {
  let saved;
  const persist = { save(rows) { saved = rows; } };
  const { hub, enrollFor } = setup({ persist });
  const { token } = enrollFor('A');
  hub.heartbeat(token, { orchestrator: { state: 'running' } });
  const save = persist.save;
  persist.save = () => { throw new Error('disk full'); };
  assert.throws(() => hub.pushUpdate('A', { n: 1 }), /disk full/);
  assert.deepEqual(await hub.poll(token, { waitMs: 0 }), {});
  persist.save = save;
  const { seq } = hub.pushUpdate('A', { n: 2 });
  assert.ok(saved[0].inboxThrough >= seq);
});

test('hosted inbox: retry a declined update before accepting the rest of the batch', async () => {
  const { hub, enrollFor } = setup();
  const { token } = enrollFor('A');
  hub.heartbeat(token, { orchestrator: { state: 'running' } });
  for (const n of [1, 2, 3]) hub.pushUpdate('A', { n });
  const stop = new AbortController();
  const attempts = [], acks = [];
  const host = {
    start() {}, stop() {}, status: () => ({ state: 'running' }),
    deliver({ n }) { attempts.push(n); return attempts.length !== 2; },
  };
  await runLoop({}, {
    host, signal: stop.signal, agentLogins: () => [], sleep: async () => {},
    fetchImpl: async (url, opts) => {
      if (url.endsWith('heartbeat')) return Response.json({});
      const { ack } = JSON.parse(opts.body);
      acks.push(ack);
      if (acks.length === 3) stop.abort();
      return Response.json(await hub.poll(token, { ack, waitMs: 0 }));
    },
  });
  assert.deepEqual(attempts, [1, 2, 2, 3]);
  assert.deepEqual(acks, [0, 1, 3]);
  assert.deepEqual(await hub.poll(token, { waitMs: 0 }), {});
});

test('hosted inbox: wait for IPC acceptance even when send reports backpressure', async () => {
  const child = new EventEmitter();
  child.connected = true;
  child.send = ({ update }, done) => {
    queueMicrotask(() => done(update.n === 1 ? new Error('closed') : null));
    return false;
  };
  const host = createOrchestratorHost({ tenantId: '123' }, {
    appDir: '.', agents: () => [], spawnImpl: () => child,
  });
  assert.equal(await host.deliver({ n: 1 }), false);
  host.start();
  assert.equal(await host.deliver({ n: 1 }), false);
  assert.equal(await host.deliver({ n: 2 }), true);
  child.connected = false;
  assert.equal(await host.deliver({ n: 3 }), false);
});

async function serve(hub) {
  const server = http.createServer(createRunnerHandler(hub, { publicUrl: 'http://127.0.0.1' }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}
const fakeSpawn = (script) => (bin, args, o) => spawn(process.execPath, ['-e', script], o);

test('end to end over HTTP: enroll, run job, stream output, survive dropped connection', async () => {
  const hub = createRunnerHub();
  const { server, url } = await serve(hub);
  const projects = mkdtempSync(join(tmpdir(), 'proj-')); mkdirSync(join(projects, 'app'));
  try {
    const { code } = hub.createEnrollment('A');
    let saved; const cfg = await enroll(url, code, { agents: ['claude'], save: (c) => { saved = c; } });
    cfg.projectsDir = projects;
    assert.ok(saved.token);
    const id = hub.submitJob('A', { agent: 'claude', project: 'app', prompt: 'hi' });
    const { job } = await hub.poll(cfg.token, { waitMs: 0 });
    let fails = 1;                                              // first events call drops
    const flaky = (u, o) => (u.endsWith('/events') && fails-- > 0 ? Promise.reject(new Error('net')) : fetch(u, o));
    const final = await runJob(cfg, job, { fetchImpl: flaky, spawnImpl: fakeSpawn("console.log('hello'); console.error('warn')") });
    assert.equal(final.exitCode, 0);
    const j = hub.getJob('A', id);
    assert.equal(j.state, 'done');
    assert.ok(j.events.some((e) => e.text.includes('hello')) && j.events.some((e) => e.stream === 'stderr'));
  } finally { server.closeAllConnections(); server.close(); }
});

test('cancel kills the child; revoke makes the loop exit and forget the token', async () => {
  const hub = createRunnerHub();
  const { server, url } = await serve(hub);
  const projects = mkdtempSync(join(tmpdir(), 'proj-')); mkdirSync(join(projects, 'app'));
  try {
    const { code } = hub.createEnrollment('A');
    const cfg = await enroll(url, code, { agents: ['claude'], save() {} }); cfg.projectsDir = projects;
    const id = hub.submitJob('A', { agent: 'claude', project: 'app', prompt: 'hi' });
    let forgotten = false;
    const loop = runLoop(cfg, { spawnImpl: fakeSpawn('setInterval(()=>{},1000)'), forget: () => { forgotten = true; }, sleep: () => new Promise((r) => setTimeout(r, 10)) });
    for (let i = 0; i < 50 && hub.getJob('A', id).state !== 'running'; i++) await new Promise((r) => setTimeout(r, 20));
    hub.revoke('A', cfg.runnerId);
    assert.equal(await loop, 'revoked');
    assert.ok(forgotten);
    assert.equal(hub.getJob('A', id).state, 'lost');
  } finally { server.closeAllConnections(); server.close(); }
});

test('HTTP rejects bad tokens and serves the installer with the gateway url', async () => {
  const hub = createRunnerHub();
  const { server, url } = await serve(hub);
  try {
    const r = await fetch(`${url}/v1/runner/poll`, { method: 'POST', headers: { authorization: 'Bearer nope' }, body: '{}' });
    assert.equal(r.status, 401);
    const sh = await (await fetch(`${url}/install.sh`)).text();
    assert.ok(sh.includes('http://127.0.0.1/runner.mjs') || sh.includes('GATEWAY="http://127.0.0.1"'));
    // Files are served as bytes, not as a JSON-serialized Buffer (the installer runs this file).
    assert.ok((await (await fetch(`${url}/runner.mjs`)).text()).startsWith('#!/usr/bin/env node'));
    assert.equal((await fetch(`${url}/app.tar.gz`)).status, 404);   // no bundle configured
  } finally { server.closeAllConnections(); server.close(); }
});

test('hosted inbox: updates reach only the tenant\'s orchestrator runner, are resent until acked, status is sanitized', async () => {
  const { hub, enrollFor } = setup();
  const a = enrollFor('A'); const b = enrollFor('B');
  hub.heartbeat(a.token, { version: '0.2.0<script>', agents: [{ id: 'claude', found: true, loggedIn: 'yes', token: 'leak' }, { id: 'rm', found: true }],
    orchestrator: { state: 'running', error: 'x'.repeat(500) }, secret: 'leak' });
  hub.heartbeat(b.token, { orchestrator: { state: 'running' } });
  const st = hub.listRunners('A')[0].status;
  assert.equal(st.version, '0.2.0script');
  assert.deepEqual(st.agents, [{ id: 'claude', found: true, loggedIn: 'yes' }]);
  assert.equal(st.orchestrator.error.length, 160);
  assert.ok(!JSON.stringify(st).includes('leak'));
  hub.pushUpdate('A', { n: 1 }); hub.pushUpdate('A', { n: 2 });
  assert.equal((await hub.poll(b.token, { waitMs: 0 })).updates, undefined);
  const first = await hub.poll(a.token, { waitMs: 0 });
  assert.deepEqual(first.updates.map((u) => u.update.n), [1, 2]);
  assert.deepEqual((await hub.poll(a.token, { waitMs: 0, ack: 1 })).updates.map((u) => u.update.n), [2]);   // lost response: resent
  assert.deepEqual(await hub.poll(a.token, { waitMs: 0, ack: 2 }), {});
  const waiting = hub.poll(a.token, { waitMs: 5000, ack: 2 });
  hub.pushUpdate('A', { n: 3 });
  assert.equal((await waiting).updates[0].update.n, 3);                        // long poll woken by an update
  assert.throws(() => hub.pushUpdate('C', {}), { code: 'no_runner' });
  hub.heartbeat(b.token, { orchestrator: { state: 'disabled', error: 'orchestrator app not found' } });
  assert.throws(() => hub.pushUpdate('B', {}), { code: 'no_orchestrator', detail: 'orchestrator app not found' });
});
