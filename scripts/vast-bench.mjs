#!/usr/bin/env node
// Mini benchmark: can a model solve real tasks from our own history on its own?
// Each task is a closed fix commit. The model gets the parent commit as a fresh single-commit repository in a temporary folder
// (no history, so the fix cannot be peeked at) and the task text as the owner would write it. Success = the tests that the original
// fix commit added or changed pass on the model's result (they are copied in AFTER the run). The diff is saved for a blind review.
//   BENCH_TASKS=/path/tasks.json node scripts/vast-bench.mjs validate [ids]
//   BENCH_TASKS=... VAST_ENDPOINT=http://127.0.0.1:4100 DPH=1.26 node scripts/vast-bench.mjs run <label> <self|contract|claude> [ids]
// tasks.json (kept outside the repository): [{id, kind, repo, fix, tests:[files], cmd, shared:[paths], text}]
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn, execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createPrivacy } from '../src/private/privacy.mjs';
import { createAgentRegistry } from '../src/agents/agents.mjs';
import { vastAgentEnv } from '../src/vast/vast-session.mjs';
import { createCloudContract } from '../src/private/cloud-contract.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tasks = JSON.parse(fs.readFileSync(process.env.BENCH_TASKS, 'utf8'));
const WORK = process.env.BENCH_DIR || '/tmp/vbench';
const [cmd, ...rest] = process.argv.slice(2);
const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.email=bench@example.com', '-c', 'user.name=bench', ...a], { cwd, encoding: 'utf8', maxBuffer: 1 << 28 });
const pick = (ids) => (ids ? tasks.filter((t) => ids.split(',').includes(t.id)) : tasks);

function prepare(task, dir, commit = `${task.fix}~1`) {
  fs.rmSync(dir, { recursive: true, force: true });
  const repo = path.join(dir, 'repo'); fs.mkdirSync(repo, { recursive: true });
  const tar = spawnSync('sh', ['-c', `git -C ${JSON.stringify(task.repo)} archive ${commit} | tar -x -C ${JSON.stringify(repo)}`]);
  if (tar.status) throw new Error(`archive failed: ${tar.stderr}`);
  git(repo, 'init', '-q', '-b', 'main');
  for (const l of task.shared || []) { fs.mkdirSync(path.dirname(path.join(repo, l)), { recursive: true }); fs.symlinkSync(path.join(task.repo, l), path.join(repo, l)); }
  fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), (task.shared || []).map((l) => `/${l}`).join('\n') + '\n');
  git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'baseline');
  return repo;
}
const hidden = (task, repo) => { for (const f of task.tests) { fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true }); fs.writeFileSync(path.join(repo, f), execFileSync('git', ['-C', task.repo, 'show', `${task.fix}:${f}`], { maxBuffer: 1 << 26 })); } };
function runTests(task, repo) {
  const r = spawnSync('sh', ['-c', task.cmd], { cwd: repo, encoding: 'utf8', timeout: 300000, env: { ...process.env, ORBIT_LANG: 'en', CI: '1' } });
  return { pass: r.status === 0, tail: `${r.stdout || ''}${r.stderr || ''}`.slice(-700) };
}

if (cmd === 'validate') {
  for (const task of pick(rest[0])) {
    const dir = path.join(WORK, 'validate', task.id);
    let repo = prepare(task, dir); hidden(task, repo);
    const before = runTests(task, repo);
    repo = prepare(task, dir, task.fix); hidden(task, repo);
    const after = runTests(task, repo);
    console.log(JSON.stringify({ id: task.id, failsOnParent: !before.pass, passesOnFix: after.pass, ...(after.pass ? {} : { tail: after.tail.slice(-400) }) }));
  }
  process.exit(0);
}

const [label, mode, ids] = rest;
const registry = createAgentRegistry(process.env);
const vast = registry.getExact('vast');
const out = path.join(WORK, `results-${label}-${mode}.jsonl`);
fs.mkdirSync(WORK, { recursive: true });
const log = (rec) => fs.appendFileSync(out, JSON.stringify({ t: new Date().toISOString(), ...rec }) + '\n');

let sock = null; const routes = new Map(); let contract = null;
if (mode === 'contract') {
  const state = { currentProject: 'x', onboarding: { step: 'done' } };
  const privacy = createPrivacy({ state, env: {}, save() {} });
  privacy.setPrivate('repo', true); privacy.setCloudWorkers(true);
  const tmpRoot = path.join(WORK, 'contract-tmp'); fs.mkdirSync(tmpRoot, { recursive: true });
  contract = (projectsDir) => createCloudContract({ privacy, env: process.env, projectsDir, tmpRoot, resolveBin: (id) => registry.getExact(id)?.resolvedBin || id,
    envFor: () => { const e = { ...process.env }; delete e.ANTHROPIC_BASE_URL; delete e.ANTHROPIC_AUTH_TOKEN; return e; }, codexModels: () => [],
    guardCommand: `${JSON.stringify(process.execPath)} ${JSON.stringify(path.join(root, 'scripts', 'contract-guard.mjs'))}`, audit: (e) => log({ ev: 'contract_audit', ...e }) });
  sock = path.join(WORK, `agent-${process.pid}.sock`); fs.rmSync(sock, { force: true });
  net.createServer({ allowHalfOpen: true }, (c) => {
    let raw = ''; c.setEncoding('utf8'); c.on('data', (d) => { raw += d; });
    c.on('end', async () => {
      try {
        const req = JSON.parse(raw), route = routes.get(req.token);
        if (!route || !req.cloudContract) throw new Error('No active route');
        const t0 = Date.now(), result = await route.contract.call(route, req.cloudContract);
        log({ ev: 'cloud_contract', task: route.task, agent: req.cloudContract.agent, ms: Date.now() - t0, files: (req.cloudContract.files || []).length });
        c.end(JSON.stringify({ ok: true, result }));
      } catch (e) { c.end(JSON.stringify({ ok: false, error: e.message })); }
    });
  }).listen(sock);
}

async function runModel(task, repo, dir) {
  const rec = { tools: {}, errors: 0, argErrors: 0, nameErrors: 0, guardBlocks: 0, turns: 0, contractCalls: 0 };
  let bin, args, env;
  if (mode === 'claude') {
    bin = registry.getExact('claude').resolvedBin || 'claude';
    args = ['-p', task.text, '--output-format', 'stream-json', '--verbose', '--dangerously-skip-permissions', '--model', process.env.CLAUDE_MODEL || 'sonnet'];
    env = { ...process.env, IS_SANDBOX: '1' };
    for (const k of Object.keys(env)) if (/^AGY_|^PLATFORM|^BOT_TOKEN$|^ANTHROPIC_BASE_URL$|^ANTHROPIC_AUTH_TOKEN$/i.test(k)) delete env[k];
  } else {
    bin = vast.resolvedBin || 'claude';
    const token = randomBytes(16).toString('hex');
    if (mode === 'contract') routes.set(token, { generation: 0, agentId: 'vast', projectKey: 'repo', workdir: repo, task: task.id, contract: contract(dir) });
    args = vast.buildArgs({ prompt: task.text, role: 'worker', codeMode: mode === 'self' ? 'self' : 'contractor', disallowedTools: ['WebSearch', 'EnterWorktree'], appendSystemPrompt: null,
      bridgePath: mode === 'contract' ? path.join(root, 'scripts', 'agent-bridge.mjs') : null });
    env = vastAgentEnv({ ...process.env, ...(mode === 'contract' ? { AGY_FILE_SOCKET: sock, AGY_FILE_TOKEN: token, AGY_CLOUD_CONTRACT: '1', PROJECTS_DIR: dir } : {}) }, process.env.VAST_ENDPOINT || 'http://127.0.0.1:4100');
    // No production secrets reach the task: drop everything that looks like a credential or bot setting.
    for (const k of Object.keys(env)) if (k !== 'ANTHROPIC_AUTH_TOKEN' && /^AGY_(?!FILE_|CLOUD_CONTRACT)|^PLATFORM|TOKEN|SECRET|PASSWORD|API_KEY|_KEY$|^BOT_|^OWNER_ID|^TG_|^TELEGRAM|^ORBIT_/i.test(k)) delete env[k];
  }
  const t0 = Date.now();
  const child = spawn(bin, args, { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  const killGroup = (sig) => { try { process.kill(-child.pid, sig); } catch { /* gone */ } };
  let buf = '', err = '';
  child.stderr.on('data', (d) => { err = (err + d).slice(-500); });
  const timeout = setTimeout(() => killGroup('SIGTERM'), Number(process.env.RUN_TIMEOUT_MS) || 20 * 60_000);
  child.stdout.on('data', (d) => {
    buf += d; let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (!line.startsWith('{')) continue;
      try {
        const e = JSON.parse(line);
        if (e.type === 'assistant') for (const b of e.message?.content || []) if (b.type === 'tool_use') { rec.tools[b.name] = (rec.tools[b.name] || 0) + 1; rec.turns++; if (/cloud_contract/.test(b.name)) rec.contractCalls++; }
        if (e.type === 'user') for (const b of e.message?.content || []) if (b.type === 'tool_result' && b.is_error) {
          const text = JSON.stringify(b.content); rec.errors++;
          if (/No such tool available/.test(text)) rec.nameErrors++;
          else if (/Missing required|Unknown argument|must be (a number|true or false|a list|an object|one of)|Correct call:|InputValidationError|Invalid arguments/i.test(text)) rec.argErrors++;
          (rec.errorSamples ||= []).push(text.slice(0, 160));
        }
        if (e.type === 'result') { rec.result = String(e.result || '').slice(0, 600); rec.is_error = e.is_error; rec.usage = e.usage && { in: e.usage.input_tokens, out: e.usage.output_tokens }; rec.api_cost_note = e.total_cost_usd; }
      } catch { /* partial */ }
    }
  });
  await new Promise((r) => child.on('close', (code) => { rec.exit = code; r(); }));
  clearTimeout(timeout); killGroup('SIGKILL'); // nothing the model started may outlive the task
  rec.seconds = Math.round((Date.now() - t0) / 1000);
  if (err && rec.exit) rec.stderr = err;
  return rec;
}

for (const task of pick(ids)) {
  const dir = path.join(WORK, `${label}-${mode}`, task.id);
  const repo = prepare(task, dir);
  const rec = await runModel(task, repo, dir);
  git(repo, 'add', '-A'); const diff = git(repo, 'diff', '--cached', 'HEAD');
  fs.writeFileSync(path.join(WORK, `diff-${label}-${mode}-${task.id}.patch`), diff);
  hidden(task, repo);
  const tests = runTests(task, repo);
  const dph = Number(process.env.DPH) || 0;
  const row = { ev: 'bench', task: task.id, kind: task.kind, label, mode, solved: tests.pass, ...rec, diffLines: diff.split('\n').length, gpuUsd: mode === 'claude' ? 0 : Number(((rec.seconds / 3600) * dph).toFixed(3)), testTail: tests.pass ? '' : tests.tail };
  log(row);
  console.log(JSON.stringify({ task: task.id, label, mode, solved: row.solved, seconds: row.seconds, errors: row.errors, argErrors: row.argErrors, nameErrors: row.nameErrors, turns: row.turns, contractCalls: row.contractCalls, diffLines: row.diffLines, gpuUsd: row.gpuUsd }));
}
process.exit(0);
