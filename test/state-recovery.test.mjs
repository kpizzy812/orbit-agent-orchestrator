import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

async function startup(t, raw) {
  const home = mkdtempSync(join(tmpdir(), 'orbit-'));
  const data = join(home, '.local', 'share', 'agy-bot');
  const file = join(data, 'state.json');
  mkdirSync(data, { recursive: true });
  if (raw === null) mkdirSync(file);
  else if (raw !== undefined) writeFileSync(file, raw);
  const worker = fork(new URL('../src/bot/bot.mjs', import.meta.url), [], {
    cwd: home, silent: true, execArgv: [], timeout: 10000,
    env: { HOME: home, PATH: process.env.PATH, AGY_WORKER_MODE: '1', OWNER_ID: '123' },
  });
  t.after(() => rmSync(home, { recursive: true, force: true }));
  let stderr = '', ready = false;
  worker.stderr.on('data', chunk => { stderr += chunk; });
  worker.on('message', msg => {
    if (msg.type === 'readiness') { ready = true; worker.kill(); }
  });
  const closed = new Promise((resolve, reject) => {
    worker.on('error', reject);
    worker.on('close', resolve);
  });
  worker.send({ type: 'readiness', nonce: 'startup' });
  const code = await closed;
  return { code, ready, stderr, saved: raw === null ? null : readFileSync(file, 'utf8') };
}

test('worker creates missing state and migrates an existing conversation', async t => {
  const fresh = await startup(t);
  assert.ok(fresh.ready, fresh.stderr);
  assert.deepEqual(JSON.parse(fresh.saved).jobs, {});
  const previous = await startup(t, JSON.stringify({ conversations: { app: 'session' } }));
  assert.ok(previous.ready, previous.stderr);
  assert.equal(JSON.parse(previous.saved).conversations['app:agy'], 'session');
});

test('worker stops on a read error other than a missing file', async t => {
  const result = await startup(t, null);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Cannot read state\.json/);
});

test('worker preserves invalid state and reports no file contents', async t => {
  for (const raw of ['{"jobs":{"private-marker":', '[]', '{"jobs":[]}', '{"usage":"private-marker"}']) {
    const result = await startup(t, raw);
    assert.equal(result.saved, raw);
    assert.equal(result.ready, false);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /state\.json/);
    assert.doesNotMatch(result.stderr, /private-marker/);
  }
});
