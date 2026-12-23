import test from 'node:test';
process.env.ORBIT_LANG = 'en'; // messages are asserted in English whatever the machine language is
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createPrivacy } from '../src/private/privacy.mjs';
import { createCloudContract, contractAgents, codexModel, contractorArgs, scrubEnv, secretLooking } from '../src/private/cloud-contract.mjs';
import { evaluate as jail } from '../scripts/contract-guard.mjs';

const bridge = fileURLToPath(new URL('../scripts/agent-bridge.mjs', import.meta.url));
const guard = fileURLToPath(new URL('../scripts/contract-guard.mjs', import.meta.url));

// A sandbox with a projects folder, a sealed project and a temp root outside it.
function setup({ workers = true, env = {}, codexModels = [], run } = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'contract-')));
  const projects = path.join(base, 'projects'), vault = path.join(projects, 'vault'), tmp = path.join(base, 'tmp');
  fs.mkdirSync(path.join(vault, 'src'), { recursive: true });
  fs.mkdirSync(tmp);
  fs.writeFileSync(path.join(vault, 'src', 'app.js'), 'export const add = (a, b) => a + b;\n');
  fs.writeFileSync(path.join(vault, 'notes.md'), 'PRIVATE-NOTES-SECRET-MARKER\n');
  fs.writeFileSync(path.join(vault, '.env'), 'TOKEN=value\n');
  const state = {};
  const privacy = createPrivacy({ state, env: {} });
  privacy.setPrivate('vault', true);
  privacy.setCloudWorkers(workers);
  const calls = [], audits = [];
  const fake = run || (async call => {
    calls.push({ ...call, listing: fs.readdirSync(call.cwd, { recursive: true }).sort() });
    fs.mkdirSync(path.join(call.cwd, 'src'), { recursive: true });
    fs.writeFileSync(path.join(call.cwd, 'src', 'app.js'), 'export const add = (a, b) => a + b;\nexport const sub = (a, b) => a - b;\n');
    fs.writeFileSync(path.join(call.cwd, 'src', 'new.js'), 'export const one = 1;\n');
    return 'Added sub() and one.';
  });
  const contract = createCloudContract({
    privacy, env, codexModels: () => codexModels, projectsDir: projects, tmpRoot: tmp, run: fake,
    envFor: () => ({ PATH: '/usr/bin', AGY_FILE_SOCKET: '/s', AGY_FILE_TOKEN: 'tok', VAST_API_KEY: 'k', BOT_TOKEN: 'b', HOME: '/h' }),
    audit: entry => audits.push(entry),
  });
  const route = { agentId: 'vast', workdir: vault, projectKey: 'vault', chatId: 1, threadId: 2 };
  return { base, projects, vault, tmp, privacy, contract, route, calls, audits, cleanup: () => fs.rmSync(base, { recursive: true, force: true }) };
}
const args = (extra = {}) => ({ agent: 'claude', task: 'Add a sub function.', files: ['src/app.js'], ...extra });

test('a contract returns a report and a patch that applies cleanly; the cloud never touches the project', async () => {
  const s = setup();
  try {
    const before = fs.readFileSync(path.join(s.vault, 'src', 'app.js'), 'utf8');
    const text = await s.contract.call(s.route, args());
    assert.match(text, /Added sub\(\) and one\./);
    assert.match(text, /changed src\/app\.js/);
    assert.match(text, /added src\/new\.js/);
    assert.equal(fs.readFileSync(path.join(s.vault, 'src', 'app.js'), 'utf8'), before, 'project untouched');
    assert.equal(fs.existsSync(path.join(s.vault, 'src', 'new.js')), false);
    // The patch is what the private agent applies itself.
    const patch = text.slice(text.indexOf('diff --git'));
    const copy = path.join(s.base, 'copy');
    fs.cpSync(s.vault, copy, { recursive: true });
    fs.writeFileSync(path.join(s.base, 'r.patch'), patch.endsWith('\n') ? patch : patch + '\n');
    const apply = spawnSync('git', ['apply', '--no-index', path.join(s.base, 'r.patch')], { cwd: copy, encoding: 'utf8' });
    assert.equal(apply.status, 0, apply.stderr);
    assert.match(fs.readFileSync(path.join(copy, 'src', 'app.js'), 'utf8'), /export const sub/);
    assert.equal(fs.readFileSync(path.join(copy, 'src', 'new.js'), 'utf8'), 'export const one = 1;\n');
  } finally { s.cleanup(); }
});

test('the cloud sees only the chosen files: no project path, name, notes, memory or bridge route', async () => {
  const s = setup();
  try {
    await s.contract.call(s.route, args());
    const [call] = s.calls;
    assert.deepEqual(call.listing, ['src', 'src/app.js']);
    assert.ok(!call.cwd.startsWith(s.projects + path.sep), 'working folder is outside the projects directory');
    assert.ok(!call.cwd.includes('vault'));
    const sent = JSON.stringify(call.args) + JSON.stringify(call.env);
    for (const needle of [s.vault, 'vault', 'PRIVATE-NOTES-SECRET-MARKER', 'TOKEN=value', 'AGY_FILE', 'tok', 'VAST_API_KEY', 'BOT_TOKEN']) {
      assert.ok(!sent.includes(needle), `leaked: ${needle}`);
    }
    assert.equal(call.env.ORBIT_CONTRACT_DIR, call.cwd);
    assert.equal(call.agent, 'claude');
    const claude = call.args;
    assert.ok(claude.includes('--no-session-persistence'));
    assert.ok(claude.includes('--strict-mcp-config'));
    assert.equal(claude[claude.indexOf('--allowedTools') + 1], 'Read,Write,Edit,Glob,Grep');
    assert.match(claude[claude.indexOf('--disallowedTools') + 1], /Bash/);
    assert.match(claude[claude.indexOf('--settings') + 1] || '', /./, 'guard settings passed when a guard command is configured');
  } finally { s.cleanup(); }
});

test('refused while cloud workers are off, and for anyone but the private agent', async () => {
  const off = setup({ workers: false });
  try {
    await assert.rejects(off.contract.call(off.route, args()), error => error.code === 'cloud-off' && /off/.test(error.message));
    assert.equal(off.calls.length, 0);
    assert.deepEqual(fs.readdirSync(off.tmp), [], 'nothing was created');
  } finally { off.cleanup(); }
  const on = setup();
  try {
    await assert.rejects(on.contract.call({ ...on.route, agentId: 'claude' }, args()), error => error.code === 'not-private');
    assert.equal(on.calls.length, 0);
  } finally { on.cleanup(); }
});

test('Codex is a contractor by default but never on an Astra model; a non-Astra model is always passed', async () => {
  assert.deepEqual(contractAgents(), ['claude', 'gemini', 'agy', 'codex']);
  assert.equal(codexModel('gpt-5-codex'), 'gpt-5-codex');
  assert.throws(() => codexModel('gpt-6.3-Astra'), error => error.code === 'astra-model');
  assert.equal(codexModel('', { models: [{ id: 'gpt-6.3-astra' }, { id: 'gpt-5-codex' }] }), 'gpt-5-codex', 'default Astra is replaced');
  assert.equal(codexModel('', { env: { CLOUD_CONTRACT_CODEX_MODEL: 'o-mini' }, models: [{ id: 'x' }] }), 'o-mini');
  assert.equal(codexModel('', { env: { CLOUD_CONTRACT_CODEX_MODEL: 'astra-x' }, models: [{ id: 'x' }] }), 'x');
  assert.throws(() => codexModel('', { models: [{ id: 'astra-1' }] }), error => error.code === 'astra-model');
  const s = setup({ codexModels: [{ id: 'gpt-6.3-astra' }, { id: 'gpt-5-codex' }] });
  try {
    await s.contract.call(s.route, args({ agent: 'codex' }));
    const run = s.calls.at(-1).args;
    assert.equal(run[run.indexOf('-m') + 1], 'gpt-5-codex', 'never the Codex default');
    await s.contract.call(s.route, args({ agent: 'codex', model: 'gpt-4.1' }));
    assert.equal(s.calls.at(-1).args[s.calls.at(-1).args.indexOf('-m') + 1], 'gpt-4.1');
    const before = s.calls.length;
    await assert.rejects(s.contract.call(s.route, args({ agent: 'codex', model: 'gpt-6.3-astra' })), error => error.code === 'astra-model');
    assert.equal(s.calls.length, before, 'nothing ran');
    await assert.rejects(s.contract.call(s.route, args({ agent: 'nope' })), error => error.code === 'bad-agent');
  } finally { s.cleanup(); }
  assert.deepEqual(contractorArgs('codex', 'x', { model: 'm' }).slice(0, 7), ['exec', '--ephemeral', '--skip-git-repo-check', '--sandbox', 'workspace-write', '-m', 'm']);
});

test('secrets named by the owner rule, outside paths, symlinks and bad input are refused; a whole folder is copied without secrets, links and .git', async () => {
  const s = setup();
  try {
    fs.writeFileSync(path.join(s.base, 'outside.txt'), 'outside');
    fs.symlinkSync(path.join(s.base, 'outside.txt'), path.join(s.vault, 'link.txt'));
    fs.mkdirSync(path.join(s.vault, '.git'));
    fs.writeFileSync(path.join(s.vault, '.git', 'config'), 'x');
    fs.writeFileSync(path.join(s.vault, 'big.bin'), Buffer.alloc(3_000_000, 1));
    fs.mkdirSync(path.join(s.vault, '.ssh'));
    fs.writeFileSync(path.join(s.vault, '.ssh', 'id_ed25519'), 'key');
    for (const [code, files] of [['secret', ['.env']], ['secret', ['./src/../.env']], ['secret', ['.ssh/id_ed25519']], ['outside', [path.join(s.base, 'outside.txt')]], ['outside', ['link.txt']], ['bad-input', ['missing.txt']]]) {
      await assert.rejects(s.contract.call(s.route, args({ files })), error => error.code === code, `${code}: ${files}`);
    }
    for (const name of ['../escape.js', '/abs.js']) {
      await assert.rejects(s.contract.call(s.route, args({ files: [], snippets: [{ name, text: 'x' }] })), error => error.code === 'bad-name');
    }
    await assert.rejects(s.contract.call(s.route, { agent: 'claude', task: '  ' }), error => error.code === 'bad-input');
    assert.equal(s.calls.length, 0);
    await s.contract.call(s.route, args({ files: ['.'] }));
    assert.deepEqual(s.calls[0].listing, ['big.bin', 'notes.md', 'src', 'src/app.js'], 'no .env, .git or links; a big file is fine');
    assert.equal(secretLooking('/a/.env.local'), true);
    assert.equal(secretLooking('/a/src/app.js'), false);
  } finally { s.cleanup(); }
});

test('snippets are sent as files and each call leaves one log line without content', async () => {
  const s = setup();
  try {
    await s.contract.call(s.route, { agent: 'agy', task: 'Write util.', snippets: [{ name: 'spec/util.md', text: 'Util spec' }] });
    assert.deepEqual(s.calls[0].listing, ['spec', 'spec/util.md']);
    assert.equal(s.audits.length, 1);
    assert.equal(s.audits[0].ok, true);
    assert.equal(s.audits[0].agent, 'agy');
    assert.equal(s.audits[0].caller, 'vast');
    assert.ok(!JSON.stringify(s.audits).includes('Util spec'));
  } finally { s.cleanup(); }
});

test('the temporary folder is removed after success, agent failure and timeout', async () => {
  for (const mode of ['ok', 'fail', 'timeout']) {
    let seen = '';
    const s = setup({ run: async call => {
      seen = call.cwd;
      fs.writeFileSync(path.join(call.cwd, 'src', 'app.js'), 'changed');
      if (mode === 'fail') throw Object.assign(new Error('The cloud agent failed (exit 1).'), { code: 'agent-failed' });
      if (mode === 'timeout') throw Object.assign(new Error('The cloud agent ran out of time and was stopped.'), { code: 'timeout' });
      return 'done';
    } });
    try {
      if (mode === 'ok') await s.contract.call(s.route, args());
      else await assert.rejects(s.contract.call(s.route, args()), error => error.code === (mode === 'fail' ? 'agent-failed' : 'timeout'));
      assert.ok(seen && !fs.existsSync(seen), `${mode}: folder removed`);
      assert.deepEqual(fs.readdirSync(path.join(s.tmp, 'cloud-contracts')), [], `${mode}: no leftovers`);
      assert.equal(s.audits.at(-1).ok, mode === 'ok');
    } finally { s.cleanup(); }
  }
});

test('a temp root inside the projects directory is refused', async () => {
  const s = setup();
  try {
    const inner = createCloudContract({ privacy: s.privacy, projectsDir: s.projects, tmpRoot: path.join(s.projects, 'vault'), run: async () => 'x' });
    await assert.rejects(inner.call(s.route, args()), error => error.code === 'bad-tmp');
    assert.equal(fs.existsSync(path.join(s.projects, 'vault', 'cloud-contracts', 'x')), false);
  } finally { s.cleanup(); }
});

test('contract parallelism is capped', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const s = setup({ run: async () => { await gate; return 'ok'; } });
  try {
    const first = s.contract.call(s.route, args()), second = s.contract.call(s.route, args());
    await new Promise(resolve => setTimeout(resolve, 20));
    await assert.rejects(s.contract.call(s.route, args()), error => error.code === 'busy');
    release();
    await Promise.all([first, second]);
    assert.equal(s.contract.active(), 0);
  } finally { s.cleanup(); }
});

test('the environment given to the cloud agent drops the bot route and the GPU keys', () => {
  const out = scrubEnv({ PATH: '/bin', HOME: '/h', AGY_FILE_SOCKET: 's', AGY_FILE_TOKEN: 't', AGY_CLOUD_CONTRACT: '1', VAST_API_KEY: 'k', HF_TOKEN: 'h', OWNER_ID: '1' });
  assert.deepEqual(Object.keys(out).sort(), ['HOME', 'PATH']);
});

test('the folder jail hook allows the contractor folder and refuses everything else, failing closed', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jail-')));
  try {
    fs.mkdirSync(path.join(dir, 'src'));
    fs.symlinkSync('/etc', path.join(dir, 'link'));
    const ok = input => jail({ cwd: dir, tool_input: input }, dir).allow;
    assert.equal(ok({ file_path: path.join(dir, 'src', 'a.js') }), true);
    assert.equal(ok({ file_path: 'src/new.js' }), true);
    assert.equal(ok({ pattern: 'src/**/*.js' }), true);
    for (const input of [{ file_path: '/etc/passwd' }, { file_path: '../x' }, { path: '/' }, { file_path: path.join(dir, 'link', 'passwd') }, { pattern: '../**' }, { pattern: '/root/**' }]) {
      assert.equal(ok(input), false, JSON.stringify(input));
    }
    assert.equal(jail({ cwd: dir, tool_input: {} }, '').allow, false, 'no folder configured');
    assert.equal(jail({ cwd: '/tmp', tool_input: {} }, dir).allow, false, 'working directory elsewhere');
    const run = (input, env) => spawnSync(process.execPath, [guard], { input, env: { PATH: process.env.PATH, ...env }, encoding: 'utf8' });
    assert.equal(run(JSON.stringify({ cwd: dir, tool_input: { file_path: path.join(dir, 'a') } }), { ORBIT_CONTRACT_DIR: dir }).status, 0);
    assert.equal(run(JSON.stringify({ cwd: dir, tool_input: { file_path: '/etc/passwd' } }), { ORBIT_CONTRACT_DIR: dir }).status, 2);
    assert.equal(run('garbage', { ORBIT_CONTRACT_DIR: dir }).status, 2);
    assert.equal(run(JSON.stringify({ cwd: dir, tool_input: {} }), {}).status, 2);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

function tools(env) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-'));
  try {
    fs.mkdirSync(path.join(home, 'projects'));
    const result = spawnSync(process.execPath, [bridge], {
      input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n', encoding: 'utf8', timeout: 5000,
      env: { HOME: home, PROJECTS_DIR: path.join(home, 'projects'), PATH: process.env.PATH, ...env },
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout.trim()).result.tools;
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
}

test('the bridge offers cloud_contract only to a private agent with a bot route, and lists the contractor agents', () => {
  const route = { AGY_FILE_SOCKET: '/unused.sock', AGY_FILE_TOKEN: 'task-token' };
  assert.equal(tools({}).some(tool => tool.name === 'cloud_contract'), false);
  assert.equal(tools(route).some(tool => tool.name === 'cloud_contract'), false, 'a cloud agent does not get it');
  const tool = tools({ ...route, AGY_CLOUD_CONTRACT: '1' }).find(item => item.name === 'cloud_contract');
  assert.ok(tool);
  assert.deepEqual(tool.inputSchema.properties.agent.enum, ['claude', 'gemini', 'agy', 'codex']);
  assert.deepEqual(tool.inputSchema.required, ['agent', 'task']);
});
