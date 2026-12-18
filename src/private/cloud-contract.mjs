// Cloud contractor for the private contour: a private agent (Vast) hands a written brief and a few explicitly chosen
// files to a cloud agent, which works in a throwaway neutral folder and returns a patch. The cloud agent never gets
// the private project folder, its history or its memory; the private agent applies and checks the result itself.
//
// Rules (docs/private-mode.md):
//   - only a private agent may call it, and only while the owner's "cloud workers" switch is on;
//   - only the files the caller names (inside its own working folder) and inline snippets leave the contour, capped in size;
//   - the owner is told before anything is sent (agent, bytes, file names) and again when the result is back;
//   - the working folder lives outside the projects directory and is deleted on every outcome.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { t } from '../i18n.mjs';

export const CONTRACT_AGENTS = Object.freeze(['claude', 'gemini', 'agy', 'codex']);
export const DEFAULT_MAX_BYTES = 200_000;
export const HARD_MAX_BYTES = 2_000_000;
export const MAX_TASK_CHARS = 20_000;
export const MAX_SNIPPET_CHARS = 80_000;
export const MAX_FILES = 30;
export const DEFAULT_TIMEOUT_MS = 10 * 60_000;
const MAX_TIMEOUT_MS = 30 * 60_000;
const MAX_RESULT_CHARS = 200_000;
const MAX_REPORT_CHARS = 20_000;
const MAX_RESULT_FILES = 200;
const MAX_RESULT_FILE_BYTES = 200_000;
const SKIP_DIRS = new Set(['.git', 'node_modules', '.claude', '.gemini', '.agy', '.antigravity', '.codex', '.config', '.cache']);
// Server rule: Codex never runs on the Astra server. It is also off everywhere unless the operator opts in.
const NO_CODEX_HOST = /astra/i;

const fail = (code, text) => Object.assign(new Error(text), { code });
const inside = (target, dir) => target === dir || target.startsWith(dir + path.sep);

export function contractAgents({ env = {}, hostname = os.hostname() } = {}) {
  const codex = env.CLOUD_CONTRACT_CODEX === '1' && !NO_CODEX_HOST.test(String(hostname));
  return CONTRACT_AGENTS.filter(id => id !== 'codex' || codex);
}

export function maxBytes(env = {}) {
  const n = Number(env.CLOUD_CONTRACT_MAX_BYTES);
  return Number.isInteger(n) && n >= 1000 ? Math.min(n, HARD_MAX_BYTES) : DEFAULT_MAX_BYTES;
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

// Collect what leaves the contour. Throws before anything is created or sent.
export function collectInputs({ task, files = [], snippets = [], workdir, limit }) {
  if (typeof task !== 'string' || !task.trim()) throw fail('bad-input', t('The contract needs a written task.'));
  if (task.length > MAX_TASK_CHARS) throw fail('too-big', t('The task is longer than {n} characters.', { n: MAX_TASK_CHARS }));
  if (!Array.isArray(files) || !Array.isArray(snippets)) throw fail('bad-input', t('Files and snippets must be lists.'));
  if (files.length + snippets.length > MAX_FILES) throw fail('too-big', t('At most {n} files per contract.', { n: MAX_FILES }));
  let root;
  try { root = fs.realpathSync(workdir); } catch { throw fail('bad-input', t('The working folder is not available.')); }
  const entries = new Map();
  let bytes = Buffer.byteLength(task);
  const add = (rel, buf, origin) => {
    if (entries.has(rel)) throw fail('bad-input', t('Duplicate file name: {name}', { name: rel }));
    if (buf.includes(0)) throw fail('binary', t('Binary files are not sent to the contractor: {name}', { name: rel }));
    bytes += buf.length;
    if (bytes > limit) throw fail('too-big', t('The contract is over the upload limit of {limit} bytes.', { limit }));
    entries.set(rel, { buf, origin });
  };
  for (const item of files) {
    if (typeof item !== 'string' || !item) throw fail('bad-input', t('Each file must be a path.'));
    let real;
    try { real = fs.realpathSync(path.resolve(root, item)); } catch { throw fail('bad-input', t('File not found: {name}', { name: item.slice(0, 80) })); }
    if (!inside(real, root)) throw fail('outside', t('Only files inside the current working folder may be sent: {name}', { name: item.slice(0, 80) }));
    if (secretLooking(real)) throw fail('secret', t('Refusing to send a secret-looking file: {name}', { name: path.basename(real) }));
    const st = fs.statSync(real);
    if (!st.isFile()) throw fail('bad-input', t('Not a regular file: {name}', { name: item.slice(0, 80) }));
    if (st.size > limit) throw fail('too-big', t('The contract is over the upload limit of {limit} bytes.', { limit }));
    add(cleanName(path.relative(root, real)), fs.readFileSync(real), 'file');
  }
  let snippetChars = 0;
  for (const item of snippets) {
    if (!item || typeof item.name !== 'string' || typeof item.text !== 'string') throw fail('bad-input', t('Each snippet needs a name and text.'));
    snippetChars += item.text.length;
    if (snippetChars > MAX_SNIPPET_CHARS) throw fail('too-big', t('Inline snippets are over {n} characters.', { n: MAX_SNIPPET_CHARS }));
    const rel = cleanName(item.name);
    if (secretLooking(rel)) throw fail('secret', t('Refusing to send a secret-looking file: {name}', { name: path.basename(rel) }));
    add(rel, Buffer.from(item.text), 'snippet');
  }
  return { entries, bytes };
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
  privacy, env = {}, hostname = os.hostname(), projectsDir, tmpRoot = os.tmpdir(), resolveBin = id => id, envFor = () => ({}),
  guardCommand = null, run = spawnContractor, notify = async () => {}, audit = () => {}, now = Date.now, maxParallel = 2,
}) {
  let active = 0;
  const base = () => path.join(tmpRoot, 'cloud-contracts');

  async function call(route, args = {}) {
    const caller = String(route?.agentId || '');
    if (!privacy.isPrivateAgent(caller)) throw fail('not-private', t('Only the private agent may call a cloud contractor.'));
    if (!privacy.cloudWorkers()) throw fail('cloud-off', t('Cloud contractors are off. The owner can allow cloud agents for the private orchestrator in /private.'));
    const allowed = contractAgents({ env, hostname });
    const agent = String(args.agent || '');
    if (!allowed.includes(agent)) {
      throw fail('bad-agent', agent === 'codex' ? t('Codex is not available as a contractor on this server. Use one of: {list}.', { list: allowed.join(', ') }) : t('Unknown contractor agent. Use one of: {list}.', { list: allowed.join(', ') }));
    }
    const model = args.model == null || args.model === '' ? '' : String(args.model);
    if (model && !/^[a-zA-Z0-9._:-]{1,100}$/.test(model)) throw fail('bad-input', t('Invalid model ID.'));
    const limit = maxBytes(env);
    const { entries, bytes } = collectInputs({ task: args.task, files: args.files || [], snippets: args.snippets || [], workdir: route.workdir, limit });
    if (active >= maxParallel) throw fail('busy', t('Too many cloud contracts are running. Try again later.'));

    // The neutral folder must be outside the projects directory (and so outside every sealed folder).
    const parent = base();
    fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
    const realParent = fs.realpathSync(parent);
    const realProjects = projectsDir ? fs.realpathSync(projectsDir) : null;
    if (realProjects && (inside(realParent, realProjects) || inside(realProjects, realParent))) {
      throw fail('bad-tmp', t('The contractor folder must be outside the projects directory.'));
    }
    const names = [...entries.keys()];
    const started = now();
    const record = { agent, bytes, files: names.length, at: started, caller, project: route.projectKey || '' };
    active++;
    let dir = null;
    try {
      await notify(route, t('☁️ Cloud contract: {caller} → {agent}. Sending {bytes} bytes, {count} file(s): {files}. The cloud works in a throwaway folder and returns a patch; nothing is written to the project.', {
        caller, agent, bytes, count: names.length, files: names.slice(0, 12).join(', ') + (names.length > 12 ? ', …' : '') }));
      dir = fs.mkdtempSync(path.join(realParent, 'job-'));
      fs.chmodSync(dir, 0o700);
      const work = path.join(dir, 'work');
      fs.mkdirSync(work);
      for (const [rel, { buf }] of entries) {
        const target = path.join(work, rel);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, buf, { mode: 0o600 });
      }
      const before = new Map([...entries].map(([rel, { buf }]) => [rel, buf]));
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
      audit({ ...record, ok: true, ms: now() - started, changed: changes.length, returned: text.length });
      await notify(route, t('☁️ Cloud contract finished: {agent} changed {count} file(s), {chars} characters returned to {caller}.', { caller, agent, count: changes.length, chars: text.length })).catch(() => {});
      return text;
    } catch (error) {
      audit({ ...record, ok: false, ms: now() - started, error: error.code || 'error' });
      await notify(route, t('☁️ Cloud contract with {agent} failed: {reason}', { agent, reason: String(error.message).slice(0, 200) })).catch(() => {});
      throw error;
    } finally {
      active--;
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  return { call, agents: () => contractAgents({ env, hostname }), active: () => active };
}
