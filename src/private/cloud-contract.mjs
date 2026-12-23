// Cloud contractor for the private contour: a private agent (Vast) hands a written brief and a few explicitly chosen
// files to a cloud agent, which works in a throwaway neutral folder and returns a patch. The cloud agent never gets
// the private project folder, its history or its memory; the private agent applies and checks the result itself.
//
// Rules (docs/private-mode.md):
//   - only a private agent may call it, and only while the owner's "cloud workers" switch is on;
//   - the caller names the files, folders (a copy of the needed part of the project, or all of it) and snippets to send;
//   - every call leaves one line in the log ("Vast called X"); there are no size limits, the owner accepts what is sent;
//   - the working folder lives outside the projects directory and is deleted on every outcome.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { t } from '../i18n.mjs';

export const CONTRACT_AGENTS = Object.freeze(['claude', 'gemini', 'agy', 'codex']);
export const MAX_TASK_CHARS = 100_000; // one command-line argument must stay under the OS limit
export const DEFAULT_TIMEOUT_MS = 10 * 60_000;
const MAX_TIMEOUT_MS = 30 * 60_000;
const MAX_RESULT_CHARS = 1_000_000;
const MAX_REPORT_CHARS = 20_000;
const MAX_RESULT_FILES = 2000;
const MAX_RESULT_FILE_BYTES = 1_000_000;
const SKIP_DIRS = new Set(['.git', 'node_modules', '.claude', '.gemini', '.agy', '.antigravity', '.codex', '.config', '.cache']);
// Owner rule: Codex never runs on an Astra model (it burns the usage limit). The model is always passed explicitly.
const ASTRA = /astra/i;

const fail = (code, text) => Object.assign(new Error(text), { code });
const inside = (target, dir) => target === dir || target.startsWith(dir + path.sep);

export const contractAgents = () => [...CONTRACT_AGENTS];

// The model for a Codex contract: the caller's choice, else CLOUD_CONTRACT_CODEX_MODEL, else the first listed non-Astra model.
export function codexModel(requested, { env = {}, models = [] } = {}) {
  if (requested) {
    if (ASTRA.test(requested)) throw fail('astra-model', t('Codex may not run on an Astra model as a contractor. Pass another model.'));
    return requested;
  }
  const pick = [env.CLOUD_CONTRACT_CODEX_MODEL, ...models.map(m => m?.id)].find(id => typeof id === 'string' && id && !ASTRA.test(id));
  if (!pick) throw fail('astra-model', t('No non-Astra Codex model is known. Pass a model for the Codex contractor.'));
  return pick;
}

function timeoutMs(env = {}) {
  const n = Number(env.CLOUD_CONTRACT_TIMEOUT_MS);
  return Number.isInteger(n) && n >= 10_000 ? Math.min(n, MAX_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS;
}

// Files that must never be handed to anybody, whatever the brief says.
export function secretLooking(file) {
  const name = path.basename(file).toLowerCase();
  return /^\.env(\.|$)|\.env$|^\.netrc$|^\.npmrc$|^\.pgpass$|^credentials?(\.|$)|^id_(rsa|dsa|ecdsa|ed25519)$|\.(pem|key|p12|pfx|keystore|kdbx)$/.test(name)
    || /\/\.(ssh|gnupg|aws|docker|kube)\//.test(file);
}

// A relative name for a file inside the contractor folder; never absolute, never leaving the folder.
function cleanName(name) {
  const rel = path.posix.normalize(String(name || '').replace(/\\/g, '/'));
  if (!rel || rel === '.' || rel.startsWith('/') || rel === '..' || rel.startsWith('../') || rel.split('/').some(part => SKIP_DIRS.has(part))) {
    throw fail('bad-name', t('Invalid file name for the contractor: {name}', { name: String(name).slice(0, 80) }));
  }
  return rel;
}

// Collect what goes to the contractor: files, whole folders (inside the caller's working folder) and inline snippets.
// There is no size limit and no per-file accounting: the owner accepts that whatever is named leaves the contour.
export function collectInputs({ task, files = [], snippets = [], workdir }) {
  if (typeof task !== 'string' || !task.trim()) throw fail('bad-input', t('The contract needs a written task.'));
  if (task.length > MAX_TASK_CHARS) throw fail('too-big', t('The task is longer than {n} characters.', { n: MAX_TASK_CHARS }));
  if (!Array.isArray(files) || !Array.isArray(snippets)) throw fail('bad-input', t('Files and snippets must be lists.'));
  let root;
  try { root = fs.realpathSync(workdir); } catch { throw fail('bad-input', t('The working folder is not available.')); }
  const entries = new Map();
  const addFile = (rel, real) => { if (!entries.has(rel)) entries.set(rel, fs.readFileSync(real)); };
  const addTree = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink() || SKIP_DIRS.has(entry.name) || secretLooking(path.join(dir, entry.name))) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) addTree(full);
      else if (entry.isFile()) addFile(cleanName(path.relative(root, full)), full);
    }
  };
  for (const item of files) {
    if (typeof item !== 'string' || !item) throw fail('bad-input', t('Each file must be a path.'));
    let real;
    try { real = fs.realpathSync(path.resolve(root, item)); } catch { throw fail('bad-input', t('File not found: {name}', { name: item.slice(0, 80) })); }
    if (!inside(real, root)) throw fail('outside', t('Only files inside the current working folder may be sent: {name}', { name: item.slice(0, 80) }));
    const st = fs.statSync(real);
    if (secretLooking(real)) throw fail('secret', t('Secret-looking files are never sent to the contractor: {name}', { name: item.slice(0, 80) }));
    if (st.isDirectory()) addTree(real);
    else if (st.isFile()) addFile(cleanName(path.relative(root, real)), real);
    else throw fail('bad-input', t('Not a regular file: {name}', { name: item.slice(0, 80) }));
  }
  for (const item of snippets) {
    if (!item || typeof item.name !== 'string' || typeof item.text !== 'string') throw fail('bad-input', t('Each snippet needs a name and text.'));
    const rel = cleanName(item.name);
    if (entries.has(rel)) throw fail('bad-input', t('Duplicate file name: {name}', { name: rel }));
    entries.set(rel, Buffer.from(item.text));
  }
  return { entries };
}

const PREFACE = [
  'You are an outside contractor. Work only inside the current folder: it holds the only files you are given.',
  'Do not look for, open or list anything outside it, and do not run shell commands.',
  'Write the requested code by creating or editing files here. Finish with a short report: what you changed and why, and anything the customer must check.',
  'The task:',
].join('\n');

// Arguments of the non-interactive run for each cloud agent. No Bash and no MCP bridge for Claude; the file tools pass the
// folder jail hook. The other CLIs run with their edit-only modes and the folder as their working directory.
export function contractorArgs(agent, prompt, { model = '', settings = null } = {}) {
  const text = prompt.startsWith('-') ? ` ${prompt}` : prompt;
  if (agent === 'claude') {
    const args = ['-p', text, '--output-format', 'text', '--no-session-persistence', '--permission-mode', 'acceptEdits',
      '--allowedTools', 'Read,Write,Edit,Glob,Grep', '--disallowedTools', 'Bash,WebFetch,WebSearch,Agent,NotebookEdit',
      '--strict-mcp-config', '--mcp-config', JSON.stringify({ mcpServers: {} })];
    if (settings) args.push('--settings', JSON.stringify(settings));
    if (model) args.push('--model', model);
    return args;
  }
  if (agent === 'agy') return ['-p', text, '--output-format', 'text', '--mode', 'accept-edits', ...(model ? ['--model', model] : [])];
  if (agent === 'gemini') return ['-p', text, '--approval-mode', 'auto_edit', ...(model ? ['-m', model] : [])];
  if (agent === 'codex') return ['exec', '--ephemeral', '--skip-git-repo-check', '--sandbox', 'workspace-write', ...(model ? ['-m', model] : []), text];
  throw fail('bad-agent', t('Unknown agent.'));
}

// Environment of the contractor process: no route back to the bot, no private-contour variables.
export function scrubEnv(env) {
  const out = { ...env };
  for (const key of Object.keys(out)) {
    if (/^AGY_(FILE_|AGENT_BRIDGE|CLOUD_CONTRACT)|^VAST_|^HF_TOKEN$|^HUGGING_?FACE|^BOT_TOKEN$|^OWNER_ID$/i.test(key)) delete out[key];
  }
  return out;
}

export function spawnContractor({ bin, args, cwd, env, timeout, signal }) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], signal });
    let out = '', err = '', timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeout);
    child.stdout.on('data', chunk => { out = (out + chunk).slice(-200_000); });
    child.stderr.on('data', chunk => { err = (err + chunk).slice(-12_000); });
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', (code, sig) => {
      clearTimeout(timer);
      if (timedOut) return reject(fail('timeout', t('The cloud agent ran out of time and was stopped.')));
      if (code || sig) return reject(fail('agent-failed', t('The cloud agent failed (exit {code}).', { code: code ?? sig })));
      resolve(out.trim() || err.trim());
    });
  });
}

// Walk the finished folder (regular files only) and describe what changed relative to what was sent.
function collectChanges(dir, before) {
  const found = new Map();
  const skipped = [];
  const walk = (current, rel) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (found.size + skipped.length > MAX_RESULT_FILES) return;
      const name = rel ? `${rel}/${entry.name}` : entry.name;
      const full = path.join(current, entry.name);
      if (entry.isSymbolicLink()) { skipped.push(`${name} (link)`); continue; }
      if (entry.isDirectory()) { if (!SKIP_DIRS.has(entry.name)) walk(full, name); continue; }
      if (!entry.isFile()) continue;
      const st = fs.statSync(full);
      if (st.size > MAX_RESULT_FILE_BYTES) { skipped.push(`${name} (too large)`); continue; }
      const buf = fs.readFileSync(full);
      if (buf.includes(0)) { skipped.push(`${name} (binary)`); continue; }
      found.set(name, buf);
    }
  };
  walk(dir, '');
  const changes = [];
  for (const [name, buf] of found) {
    const old = before.get(name);
    if (!old) changes.push({ name, kind: 'added', after: buf, before: Buffer.alloc(0) });
    else if (!old.equals(buf)) changes.push({ name, kind: 'changed', after: buf, before: old });
  }
  for (const [name, old] of before) if (!found.has(name) && !skipped.some(s => s.startsWith(`${name} (`))) changes.push({ name, kind: 'deleted', after: Buffer.alloc(0), before: old });
  return { changes, skipped };
}

// Unified diff that `git apply` / `patch -p1` accept; made by `diff` from two small temp files.
function patchFor(change, scratch) {
  const a = path.join(scratch, 'a'), b = path.join(scratch, 'b');
  fs.writeFileSync(a, change.before); fs.writeFileSync(b, change.after);
  const base = change.kind === 'added' ? '/dev/null' : `a/${change.name}`;
  const next = change.kind === 'deleted' ? '/dev/null' : `b/${change.name}`;
  const run = spawnSync('diff', ['-u', '--label', base, '--label', next, change.kind === 'added' ? '/dev/null' : a, change.kind === 'deleted' ? '/dev/null' : b], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  const head = `diff --git a/${change.name} b/${change.name}\n${change.kind === 'added' ? 'new file mode 100644\n' : change.kind === 'deleted' ? 'deleted file mode 100644\n' : ''}`;
  return run.status === 1 ? head + run.stdout : '';
}

export function createCloudContract({
  privacy, env = {}, codexModels = () => [], projectsDir, tmpRoot = os.tmpdir(), resolveBin = id => id, envFor = () => ({}),
  guardCommand = null, run = spawnContractor, audit = () => {}, now = Date.now, maxParallel = 2,
}) {
  let active = 0;
  const base = () => path.join(tmpRoot, 'cloud-contracts');

  async function call(route, args = {}) {
    const caller = String(route?.agentId || '');
    if (!privacy.isPrivateAgent(caller)) throw fail('not-private', t('Only the private agent may call a cloud contractor.'));
    if (!privacy.cloudWorkers()) throw fail('cloud-off', t('Cloud contractors are off. The owner can allow cloud agents for the private orchestrator in /private.'));
    const allowed = contractAgents();
    const agent = String(args.agent || '');
    if (!allowed.includes(agent)) {
      throw fail('bad-agent', t('Unknown contractor agent. Use one of: {list}.', { list: allowed.join(', ') }));
    }
    let model = args.model == null || args.model === '' ? '' : String(args.model);
    if (model && !/^[a-zA-Z0-9._:-]{1,100}$/.test(model)) throw fail('bad-input', t('Invalid model ID.'));
    if (agent === 'codex') model = codexModel(model, { env, models: codexModels() });
    const { entries } = collectInputs({ task: args.task, files: args.files || [], snippets: args.snippets || [], workdir: route.workdir });
    if (active >= maxParallel) throw fail('busy', t('Too many cloud contracts are running. Try again later.'));

    // The neutral folder must be outside the projects directory (and so outside every sealed folder).
    const parent = base();
    fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
    const realParent = fs.realpathSync(parent);
    const realProjects = projectsDir ? fs.realpathSync(projectsDir) : null;
    if (realProjects && (inside(realParent, realProjects) || inside(realProjects, realParent))) {
      throw fail('bad-tmp', t('The contractor folder must be outside the projects directory.'));
    }
        const started = now();
    const record = { at: started, caller, agent };
    active++;
    let dir = null;
    try {
      dir = fs.mkdtempSync(path.join(realParent, 'job-'));
      fs.chmodSync(dir, 0o700);
      const work = path.join(dir, 'work');
      fs.mkdirSync(work);
      for (const [rel, buf] of entries) {
        const target = path.join(work, rel);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, buf, { mode: 0o600 });
      }
      const before = new Map(entries);
      const settings = guardCommand ? { hooks: { PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: guardCommand }] }] } } : null;
      const childEnv = { ...scrubEnv(envFor(agent)), ORBIT_CONTRACT_DIR: work };
      const report = await run({
        agent, bin: resolveBin(agent), cwd: work, env: childEnv, timeout: timeoutMs(env),
        args: contractorArgs(agent, `${PREFACE}\n${args.task}`, { model, settings }),
      });
      const { changes, skipped } = collectChanges(work, before);
      const scratch = path.join(dir, 'scratch');
      fs.mkdirSync(scratch);
      let patch = '';
      for (const change of changes) patch += patchFor(change, scratch);
      const truncated = patch.length > MAX_RESULT_CHARS;
      const text = [
        t('Cloud contractor {agent} finished. Apply and verify the patch yourself; nothing was written to your project.', { agent }),
        `${t('Changed files')}: ${changes.map(c => `${c.kind} ${c.name}`).join(', ') || t('none')}`,
        ...(skipped.length ? [`${t('Not returned')}: ${skipped.join(', ')}`] : []),
        '', `${t('Report')}:`, String(report || t('(no report)')).slice(0, MAX_REPORT_CHARS),
        '', `${t('Patch (git apply)')}:${truncated ? ` ${t('TRUNCATED at {n} characters; ask for fewer changes.', { n: MAX_RESULT_CHARS })}` : ''}`,
        patch.slice(0, MAX_RESULT_CHARS) || t('(no file changes)'),
      ].join('\n');
      audit({ ...record, ok: true, ms: now() - started });
      return text;
    } catch (error) {
      audit({ ...record, ok: false, ms: now() - started, error: error.code || 'error' });
      throw error;
    } finally {
      active--;
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  return { call, agents: () => contractAgents(), active: () => active };
}
