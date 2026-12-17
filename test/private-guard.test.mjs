import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { evaluate, readDirs } from '../scripts/private-guard.mjs';

const dirs = ['/p/vault'];
const call = (tool_input, cwd = '/p/app') => evaluate({ cwd, tool_input }, dirs);

test('tool calls that touch a sealed folder are refused, with the project named', () => {
  for (const input of [
    { file_path: '/p/vault/src/a.js' }, { path: '/p/vault' }, { command: 'cat /p/vault/.env' },
    { command: 'cd ../vault && ls' }, { command: 'grep -r token ../vault/src' }, { pattern: '../vault/**/*.js' },
    { command: 'git -C /p/vault log' }, { command: 'cp "../vault/a" .' },
  ]) {
    const verdict = call(input);
    assert.equal(verdict.allow, false, JSON.stringify(input));
    assert.match(verdict.message, /vault is a private project/);
  }
  assert.equal(call({ command: 'ls' }, '/p/vault').allow, false, 'running inside the folder is refused too');
});

test('ordinary work in other folders and look-alike names is not blocked', () => {
  for (const input of [
    { file_path: '/p/app/src/a.js' }, { command: 'npm test' }, { command: 'cat ../vault-docs/readme' },
    { file_path: '/p/vaultx/a' }, { command: 'echo vault' }, { command: 'ls /p' }, { pattern: 'vault' },
  ]) assert.equal(call(input).allow, true, JSON.stringify(input));
  assert.equal(evaluate({ cwd: '/p/app', tool_input: { command: 'cat /p/vault/a' } }, []).allow, true, 'nothing sealed, nothing blocked');
});

test('the hook reads the folder list at call time and fails open on bad input', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'guard-'));
  try {
    const file = join(tmp, 'private-dirs.json');
    writeFileSync(file, JSON.stringify({ dirs: ['/p/vault', 'relative', 7] }));
    assert.deepEqual(readDirs(file), ['/p/vault']);
    assert.deepEqual(readDirs(join(tmp, 'missing.json')), []);
    writeFileSync(file, 'not json');
    assert.deepEqual(readDirs(file), []);
    writeFileSync(file, JSON.stringify({ dirs: ['/p/vault'] }));
    const run = (input, env = { ORBIT_PRIVATE_DIRS_FILE: file }) => spawnSync(process.execPath, ['scripts/private-guard.mjs'], { input, env: { PATH: process.env.PATH, ...env }, encoding: 'utf8' });
    const denied = run(JSON.stringify({ cwd: '/p/app', tool_input: { command: 'cat /p/vault/x' } }));
    assert.equal(denied.status, 2);
    assert.match(denied.stderr, /private project/);
    assert.equal(run(JSON.stringify({ cwd: '/p/app', tool_input: { command: 'ls' } })).status, 0);
    assert.equal(run('garbage').status, 0);
    assert.equal(run(JSON.stringify({ cwd: '/p/app', tool_input: { command: 'cat /p/vault/x' } }), {}).status, 0, 'no list configured');
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});
