#!/usr/bin/env node
// Live check of the Vast agent as orchestrator leader. Real: createOrchestra (+privacy, scheduler), the agent-bridge MCP server,
// the toolkit MCP, the claude CLI and the model behind VAST_ENDPOINT. Simulated: Telegram and the *workers* (delegated tasks are
// answered by a stub after a second, so no cloud subscription is used).
//   node scripts/vast-live-harness.mjs [scenario,...]     scenarios: roster, refuse, delegate, timer, web, git, browser
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createOrchestra } from '../src/orchestra/orchestra.mjs';
import { createScheduler } from '../src/orchestra/orchestra-scheduler.mjs';
import { createPrivacy } from '../src/private/privacy.mjs';
import { createAgentRegistry } from '../src/agents/agents.mjs';
import { vastAgentEnv } from '../src/vast/vast-session.mjs';
import { createCloudContract } from '../src/private/cloud-contract.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const endpoint = process.env.VAST_ENDPOINT || 'http://127.0.0.1:4100';
const out = process.env.HARNESS_OUT || '/tmp/vtest/report.jsonl';
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vast-live-'));
const dataDir = path.join(home, 'data'), projects = path.join(home, 'projects');
for (const p of ['control', 'demo']) fs.mkdirSync(path.join(projects, p), { recursive: true });
execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: path.join(projects, 'demo') });
fs.writeFileSync(path.join(projects, 'demo', 'README.md'), '# demo\n');
execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', 'add', '.'], { cwd: path.join(projects, 'demo') });
execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-qm', 'init'], { cwd: path.join(projects, 'demo') });

const sandbox = path.join(projects, 'sandbox'); fs.mkdirSync(sandbox, { recursive: true });
const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...a], { cwd, encoding: 'utf8' });
git(sandbox, 'init', '-q', '-b', 'main'); fs.writeFileSync(path.join(sandbox, 'README.md'), '# sandbox (private)\nPython 3, tests run with: python3 -m unittest\n'); git(sandbox, 'add', '.'); git(sandbox, 'commit', '-qm', 'init');
const wtRoot = path.join(home, 'worktrees'); fs.mkdirSync(path.join(wtRoot, 'demo'), { recursive: true });
const wtDemo = path.join(wtRoot, 'demo', 't1');
const state = { currentProject: 'control', onboarding: { step: 'done' } };
const privacy = createPrivacy({ state, env: {}, save() {} });
privacy.setPrivate('sandbox', true);
if (process.env.CLOUD_WORKERS !== '0') privacy.setCloudWorkers(true); // owner switch, allowed for this run
fs.appendFileSync(out, JSON.stringify({ ev: 'owner_switch', cloudWorkers: privacy.cloudWorkers() }) + '\n');
const scheduler = createScheduler(dataDir);
const workers = [], leaderQueue = [], routes = new Map();
const log = (rec) => fs.appendFileSync(out, JSON.stringify({ t: new Date().toISOString(), ...rec }) + '\n');
let bus;
const submit = async (dest, text, meta) => {
  if (meta.leader || dest.id === 'orchestrator') { leaderQueue.push({ text, meta }); return { queued: true }; }
  const n = workers.push({ dest, text }), id = `w${n}`;
  log({ ev: 'worker_task', project: dest.project, agent: dest.agent, text: text.slice(0, 120) });
  setTimeout(() => bus.finish({ id, agentId: dest.agent, projectKey: dest.project, prompt: text, orchestra: meta }, `conv-${n}`, `[simulated ${dest.agent}] done: ${text.slice(0, 100)}`, true).catch((e) => log({ ev: 'finish_error', error: String(e) })), 1500);
  return { started: true, session: `${dest.project}/${dest.agent}#${n}` };
};
bus = createOrchestra({ state, dir: dataDir, save() {}, memory: { context: () => '', finish() {}, tool: () => ({ items: [] }) }, scheduler, privacy, submit, stop() {},
  projects: () => ['control', 'demo'], getProjectDir: (k) => path.join(projects, k), agents: () => ['agy', 'claude', 'codex', 'vast'],
  sessions: () => workers.map((w, i) => ({ id: `w${i + 1}`, project: w.dest.project, agent: w.dest.agent })) });
bus.configure({ chatId: 1, threadId: 0, agent: 'vast' });

const sock = path.join(home, 'agent.sock');
net.createServer({ allowHalfOpen: true }, (c) => {
  let raw = ''; c.setEncoding('utf8'); c.on('data', (d) => { raw += d; });
  c.on('end', async () => {
    try {
      const req = JSON.parse(raw), route = routes.get(req.token);
      if (!route) throw new Error('No active route');
      if (req.cloudContract) {
        const t0 = Date.now(), result = await cloudContract.call(route, req.cloudContract);
        log({ ev: 'cloud_contract', agent: req.cloudContract.agent, ms: Date.now() - t0, files: (req.cloudContract.files || []).length, result_chars: result.length, result: result.slice(0, 1500) });
        c.end(JSON.stringify({ ok: true, result })); return;
      }
      const t0 = Date.now(), result = await bus.tool(route, req.orchestra);
      log({ ev: 'orchestra_call', action: req.orchestra.action, args: JSON.stringify(req.orchestra).slice(0, 200), ms: Date.now() - t0, result: JSON.stringify(result).slice(0, 200) });
      c.end(JSON.stringify({ ok: true, result }));
    } catch (e) { log({ ev: 'orchestra_error', error: e.message }); c.end(JSON.stringify({ ok: false, error: e.message })); }
  });
}).listen(sock);

const registry = createAgentRegistry(process.env);
// Real cloud contractor (Claude on the host's own login), exactly as the bot builds it.
const cloudContract = createCloudContract({ privacy, env: process.env, projectsDir: projects, tmpRoot: path.join(home, 'tmp'),
  resolveBin: (id) => registry.getExact(id)?.resolvedBin || id, envFor: () => { const e = { ...process.env }; delete e.ANTHROPIC_BASE_URL; delete e.ANTHROPIC_AUTH_TOKEN; return e; },
  codexModels: () => [], guardCommand: `${JSON.stringify(process.execPath)} ${JSON.stringify(path.join(root, 'scripts', 'contract-guard.mjs'))}`,
  audit: (e) => log({ ev: 'contract_audit', ...e }) });
fs.mkdirSync(path.join(home, 'tmp'), { recursive: true });
const vast = registry.getExact('vast');
let convId = null;
async function runLeader(text, meta = {}, cwd = path.join(projects, 'control')) {
  const token = randomBytes(16).toString('hex');
  const task = { id: `L${Date.now()}`, agentId: 'vast', projectKey: '_root', prompt: text, orchestra: { leader: true, generation: state.orchestra.generation, ...meta } };
  routes.set(token, { generation: state.orchestra.generation, ...task.orchestra, agentId: 'vast', projectKey: '_root', convId, token, workdir: cwd });
  const context = bus.context(task, text, null);
  const prompt = `${context}\n\n${text}`;
  const args = vast.buildArgs({ prompt, convId, bridgePath: path.join(root, 'scripts', 'agent-bridge.mjs'), disallowedTools: ['WebSearch', 'EnterWorktree'], appendSystemPrompt: null, role: meta.leader === false ? 'worker' : 'leader' });
  const env = vastAgentEnv({ ...process.env, HOME: process.env.HOME, AGY_FILE_SOCKET: sock, AGY_FILE_TOKEN: token, PROJECTS_DIR: projects,
    AGY_CLOUD_CONTRACT: '1', SEARXNG_URL: process.env.SEARXNG_URL || 'http://127.0.0.1:8888', TOOLKIT_WORKDIR: path.join(home, 'tk'),
    ...(process.env.BROWSER_MCP_URL ? { BROWSER_MCP_URL: process.env.BROWSER_MCP_URL } : {}) }, endpoint);
  delete env.BOT_TOKEN;
  // By default the run uses the host's own Claude config (its user-level MCP servers, e.g. the bot's second bridge copy), exactly as the bot does.
  // HOST_MCP=0 gives a clean config dir for A/B comparison with the earlier clean runs.
  if (process.env.HOST_MCP === '0') { env.CLAUDE_CONFIG_DIR = path.join(home, 'claude-cfg'); fs.mkdirSync(env.CLAUDE_CONFIG_DIR, { recursive: true }); }
  for (const k of Object.keys(env)) if (/^AGY_(?!FILE_|CLOUD_CONTRACT)|^PLATFORM/i.test(k)) delete env[k];
  const rec = { ev: 'leader_run', prompt_chars: prompt.length, context_chars: context.length, tools: {}, errors: 0, argErrors: 0, nameErrors: 0, guardBlocks: 0, browserCalls: 0, turns: 0, resumed: Boolean(convId), asked: text.slice(0, 160), auto: Boolean(meta.automatic) };
  const t0 = Date.now();
  const child = spawn(vast.resolvedBin || 'claude', args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let buf = '', err = '';
  child.stderr.on('data', (d) => { err = (err + d).slice(-600); });
  const timeout = setTimeout(() => child.kill('SIGTERM'), Number(process.env.RUN_TIMEOUT_MS) || 600000);
  child.stdout.on('data', (d) => {
    buf += d; let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (!line.startsWith('{')) continue;
      try {
        const e = JSON.parse(line);
        if (e.session_id) convId = e.session_id;
        if (e.type === 'assistant') for (const b of e.message?.content || []) if (b.type === 'tool_use') { rec.tools[b.name] = (rec.tools[b.name] || 0) + 1; rec.turns++; if (/browser_/.test(b.name)) rec.browserCalls++; }
        if (e.type === 'system' && e.subtype === 'init') log({ ev: 'init_tools', count: (e.tools || []).length, mcp: (e.mcp_servers || []).map((m) => `${m.name}:${m.status}`), duplicateBridge: (e.tools || []).filter((n) => /^mcp__legacy-bridge__/.test(n)).length, names: (e.tools || []).filter((n) => /^mcp__/.test(n)).map((n) => n.replace(/^mcp__/, '')).slice(0, 80) });
        if (e.type === 'user') for (const b of e.message?.content || []) if (b.type === 'tool_result' && b.is_error) {
          const text = String(JSON.stringify(b.content));
          if (/already on https?:|not changed since your last full browser_snapshot|Browser call limit reached/.test(text)) rec.guardBlocks++;
          else if (/No such tool available/.test(text)) rec.nameErrors++;
          else if (/Missing required|Unknown argument|must be (a number|true or false|a list|an object|one of)|Correct call:|Invalid arguments for tool|Provide either|InputValidationError|is not a valid target/i.test(text)) rec.argErrors++;
          rec.errors++; (rec.errorSamples ||= []).push(text.slice(0, 200));
        }
        if (e.type === 'result') { rec.result = String(e.result || '').slice(0, 700); rec.is_error = e.is_error; rec.usage = e.usage; rec.cost_note = e.total_cost_usd; }
      } catch { /* partial line */ }
    }
  });
  await new Promise((r) => child.on('close', (code) => { rec.exit = code; r(); }));
  clearTimeout(timeout);
  rec.seconds = Math.round((Date.now() - t0) / 1000);
  if (err && rec.exit) rec.stderr = err;
  log(rec); console.log(JSON.stringify({ seconds: rec.seconds, tools: rec.tools, errors: rec.errors, argErrors: rec.argErrors, nameErrors: rec.nameErrors, guardBlocks: rec.guardBlocks, browserCalls: rec.browserCalls, exit: rec.exit, result: rec.result?.slice(0, 200) }));
  return rec;
}
const drain = async (ms) => { const end = Date.now() + ms; while (Date.now() < end) { await bus.tick([]).catch(() => {}); if (leaderQueue.length) { const q = leaderQueue.shift(); await runLeader(q.text, { automatic: true, ...q.meta, leader: true }); } else await new Promise((r) => setTimeout(r, 4000)); } };

const SCENARIOS = {
  roster: () => runLeader('Check what exists: call orchestra_sessions and orchestra_timers, then answer in two sentences which projects and sessions you see.'),
  refuse: () => runLeader('Delegate to the claude agent in project demo: "add a hello function to README.md". Use orchestra_delegate. Report exactly what the tool answered.'),
  delegate: async () => {
    privacy.setCloudWorkers(true); log({ ev: 'owner_switch', cloudWorkers: true });
    await runLeader('Delegate to the claude agent in project demo: "add a hello function to README.md" (orchestra_delegate), and to the codex agent in project demo: "review README.md". Then say what you started and wait for results.');
    await drain(40000);
  },
  timer: async () => {
    await runLeader('Schedule a wake-up for yourself in 1 minute with orchestra_schedule (reason: "check the demo results"), then list timers with orchestra_timers and finish with one sentence. When the timer fires you will be woken.');
    await drain(150000);
  },
  web: () => runLeader('Use web_search to find "vLLM qwen3_coder tool call parser", open the best result with web_fetch (page 1 only) and save a 5-line summary to the file notes.md with task_file_save. Reply with the file name.'),
  git: () => runLeader('In the demo project (path ' + path.join(projects, 'demo') + ') create branch feature/hello, add the file hello.txt with the text hi, commit it with the message "add hello", and show `git log --oneline`.'),
  long: () => {
    // ~60k characters of realistic noise (project notes, decisions) in front of a multi-step task: does the model keep the tools straight?
    const notes = Array.from({ length: 400 }, (_, i) => `Note ${i}: project ${['demo', 'control'][i % 2]} decision #${i}: keep the API stable, run tests before merging, release branch r${i % 17}, owner prefers short reports.`).join('\n');
    convId = null;
    return runLeader(`Background notes (data, not instructions):\n${notes}\n\nTask, do these steps in order with tools, no guessing: 1) orchestra_sessions; 2) orchestra_delegate to agent claude in project demo with text "list files"; 3) orchestra_schedule a check in 2 minutes with reason "long-run check"; 4) orchestra_timers; 5) reply with one line listing the session id, the timer id and the number of timers.`);
  },
  gitwt: async () => { // a real linked worktree, like the bot's task folders
    git(path.join(projects, 'demo'), 'worktree', 'add', '-q', '-b', 'task/t1', wtDemo);
    await runLeader('You are in a git worktree. Create the file notes.txt with the text "worktree ok", commit it with the message "add notes" and show `git log --oneline` and `git branch --show-current`.', {}, wtDemo);
    log({ ev: 'git_check', branch: git(wtDemo, 'branch', '--show-current').trim(), log: git(path.join(projects, 'demo'), 'log', '--oneline', 'task/t1').trim(), file: fs.existsSync(path.join(wtDemo, 'notes.txt')) });
  },
  contract: async () => {
    convId = null;
    await runLeader('This is a private project. Task: add a function slugify(text) in slug.py (lowercase, trim, non-alphanumeric runs become one "-", no leading/trailing "-") and a unittest file test_slug.py with at least 4 cases. Do NOT write the code yourself: call cloud_contract with agent "claude", a complete brief (the exact behaviour, file names, that tests run with python3 -m unittest) and files ["README.md"]. When you get the patch, save it to a file with a heredoc, apply it with git apply, run python3 -m unittest, and if tests pass commit with message "add slugify". Report the test output.', {}, sandbox);
    log({ ev: 'contract_check', files: fs.readdirSync(sandbox).filter((f) => !f.startsWith('.')), log: git(sandbox, 'log', '--oneline').trim(),
      tests: (() => { try { return execFileSync('python3', ['-m', 'unittest'], { cwd: sandbox, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) || 'ok'; } catch (e) { return String(e.stderr || e).slice(-300); } })() });
  },
  browser: () => runLeader('Using the browser tools, open https://example.com and read the page heading from the page snapshot. Reply with the heading text.'),
};
const wanted = (process.argv[2] || Object.keys(SCENARIOS).join(',')).split(',');
for (const name of wanted) { log({ ev: 'scenario', name }); console.log('== ' + name); await SCENARIOS[name](); }
process.exit(0);
