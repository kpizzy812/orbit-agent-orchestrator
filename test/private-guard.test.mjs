import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync, rmSync } from 'node:fs';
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

test('names with spaces, symlinks and searches that start above a sealed folder are refused too', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'guard-roots-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ['real/app/src', 'real/My Vault/src', 'real/My Vaults']) mkdirSync(join(root, dir), { recursive: true });
  symlinkSync(join(root, 'real'), join(root, 'projects'));           // PROJECTS_DIR itself is a link
  symlinkSync(join(root, 'real/My Vault'), join(root, 'real/app/link'));
  const p = join(root, 'projects'), app = join(p, 'app');
  const check = (tool_name, tool_input, cwd = app) => evaluate({ tool_name, tool_input, cwd }, [join(p, 'My Vault')]).allow;
  for (const [tool, input, cwd] of [
    ['Read', { file_path: `${p}/My Vault/secret.txt` }], ['Read', { file_path: join(root, 'real/My Vault/secret.txt') }], ['Read', { file_path: 'link/secret.txt' }],
    ['Bash', { command: `cat "${p}/My Vault/a"` }], ['Bash', { command: 'cat ../My\\ Vault/a' }], ['Bash', { command: 'cat link/a' }],
    ['Grep', { pattern: 'token', path: p }], ['Grep', { pattern: 'token', path: '..' }], ['Grep', { pattern: 'token' }, p],
    ['Glob', { pattern: '../**/*.env' }], ['Glob', { pattern: '**/*.js' }, p], ['Glob', { pattern: `${p}/*/src/*` }],
    ['Bash', { command: 'grep -rn KEY ..' }], ['Bash', { command: 'cd .. && rg KEY' }], ['Bash', { command: 'find . -name "*.env"' }, p], ['Bash', { command: 'cp -a .. /tmp/x' }],
  ]) assert.equal(check(tool, input, cwd), false, `${tool} ${JSON.stringify(input)}`);
  for (const [tool, input, cwd] of [
    ['Grep', { pattern: 'token', path: 'src' }], ['Grep', { pattern: '../x', path: '.' }], ['Glob', { pattern: 'src/**' }], ['Glob', { pattern: 'app/**' }, p],
    ['Bash', { command: 'grep -rn KEY src' }], ['Bash', { command: 'grep -rn KEY app/src' }, p], ['Bash', { command: 'find src -type f' }], ['Bash', { command: 'ls ..' }],
    ['Bash', { command: `cat "${p}/My Vaults/a"` }], ['Write', { file_path: 'a.md', content: 'see src/a, and/or ../README' }],
  ]) assert.equal(check(tool, input, cwd), true, `${tool} ${JSON.stringify(input)}`);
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
