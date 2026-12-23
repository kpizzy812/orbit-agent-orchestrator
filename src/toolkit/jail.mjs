// Isolation of the Vast agent (open model, weaker instruction following, may read untrusted web pages).
// Layers: (1) env scrub, (2) PreToolUse policy (this file) — a guard rail with a deny-list of secrets plus an
// allow-list of folders, (3) scripts/vast-sandbox.sh — mount namespace that really hides secrets from every process.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ---- (1) environment ------------------------------------------------------------------------
const SECRET_NAME = /TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|HASH|CREDENTIAL|PRIVATE|SESSION_KEY|^SSH_|^AWS_|^GOOGLE_APPLICATION/i;
const KEEP_ENV = /^(ANTHROPIC_(BASE_URL|AUTH_TOKEN|MODEL|DEFAULT_\w+|SMALL_FAST_MODEL)|CLAUDE_CODE_(SUBAGENT_MODEL|DISABLE_\w+)|AGY_FILE_(SOCKET|TOKEN)|BRAVE_API_KEY|TAVILY_API_KEY|BROWSER_MCP_TOKEN|TG_MCP_TOKEN|TOOLKIT_\w+)$/;
export function scrubEnv(env) {
  const out = {};
  for (const [k, v] of Object.entries(env)) if (KEEP_ENV.test(k) || !SECRET_NAME.test(k)) out[k] = v;
  return out;
}

// ---- (2) policy ------------------------------------------------------------------------------
const SECRET_BASENAME = /^(?:\.env(?:\..+)?|.+\.env|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|.+\.(?:pem|key|p12|pfx|keystore|jks)|credentials?(?:\..+)?|\.netrc|\.npmrc|\.pypirc|\.git-credentials|\.pgpass|secrets?(?:\..+)?|authorized_keys|known_hosts)$/i;
const SAFE_BASENAME = /\.(?:example|sample|template|dist)$/i;
const SECRET_DIR = new Set(['.ssh', '.aws', '.gnupg', '.kube', '.docker', '.password-store']);
const SYSTEM_READ = ['/usr', '/bin', '/sbin', '/lib', '/lib32', '/lib64', '/etc/ssl', '/etc/ca-certificates', '/etc/alternatives', '/etc/localtime',
  '/etc/resolv.conf', '/etc/hosts', '/etc/os-release', '/etc/ld.so.cache', '/etc/mime.types', '/dev/null', '/dev/zero', '/dev/urandom', '/dev/stdin', '/dev/stdout', '/dev/stderr', '/dev/tty'];
const ENV_DUMP = /(?:^|[\s;&|(])(?:env|printenv|export\s+-p|declare\s+-[a-z]*x|compgen\s+-e)(?:\s|$|[;&|)])/;
const DYNAMIC_VAR = /\$\{?(?:HOME|OLDPWD|XDG_\w+|PROJECTS_DIR|AGY_\w+|BOT_\w+|DATA_DIR|USER|LOGNAME)\b/;

const inside = (p, dir) => p === dir || p.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);
const real = (p) => { // resolve symlinks of the longest existing prefix, so a link into a secret folder cannot hide
  let cur = p; const tail = [];
  for (let i = 0; i < 64; i++) {
    try { return path.join(fs.realpathSync(cur), ...tail.reverse()); } catch { const up = path.dirname(cur); if (up === cur) return p; tail.push(path.basename(cur)); cur = up; }
  }
  return p;
};

// For a linked worktree: the main repository's .git. The agent can rewrite the `.git` file of its folder (and files below
// the shared .git), so a pointer counts only when git's own record in the target points back to this very folder.
export function gitCommonDir(cwd) {
  try {
    const gitFile = path.join(cwd, '.git');
    if (!fs.lstatSync(gitFile).isFile()) return null;
    const dir = fs.readFileSync(gitFile, 'utf8').match(/^gitdir:\s*(.+)$/m)?.[1];
    if (!dir) return null;
    const own = fs.realpathSync(path.resolve(cwd, dir.trim()));
    if (path.basename(path.dirname(own)) !== 'worktrees') return null;
    const back = path.resolve(own, fs.readFileSync(path.join(own, 'gitdir'), 'utf8').trim());
    if (fs.realpathSync(back) !== fs.realpathSync(gitFile)) return null;
    const common = path.dirname(path.dirname(own));
    return ['HEAD', 'objects', 'refs'].every((name) => fs.existsSync(path.join(common, name))) ? common : null;
  } catch { return null; }
}

const toolkitTasks = (env, home) => env.TOOLKIT_WORKDIR || path.join(home, '.local', 'share', 'agy', 'toolkit', 'tasks');
export function jailContext(env = process.env, cwd = process.cwd()) {
  const home = env.HOME || os.homedir();
  const c = real(path.resolve(cwd));
  const allow = [c, gitCommonDir(c), toolkitTasks(env, home), os.tmpdir(), '/tmp',
    ...(env.VAST_JAIL_ALLOW || '').split(':').filter(Boolean)].filter(Boolean).map((p) => real(path.resolve(p)));
  const deny = ['/opt', '/proc', '/sys', path.join(home, '.claude'), path.join(home, '.config'), path.join(home, '.cache', 'agy'),
    ...(env.BOT_DATA_DIR ? [env.BOT_DATA_DIR] : []), ...(env.VAST_JAIL_DENY || '').split(':').filter(Boolean)].map((p) => real(path.resolve(p)));
  // The bot's own data folder is off limits even when the project is the bot repository.
  if (env.BOT_DIR) deny.push(real(path.join(env.BOT_DIR, 'data')));
  // Incoming chat files: the file-reading tools may open them, nothing may change them.
  const inbox = env.ORBIT_INBOX_DIR ? real(path.resolve(env.ORBIT_INBOX_DIR)) : null;
  return { home, cwd: c, allow, deny, inbox };
}

// Why a single path is refused, or null.
export function denyPath(raw, ctx, { reading = false } = {}) {
  const word = String(raw).replace(/^~(?=\/|$)/, ctx.home).replace(/^\$\{?HOME\}?/, ctx.home);
  const abs = path.resolve(ctx.cwd, word);
  const r = real(abs);
  const incoming = reading && ctx.inbox && inside(r, ctx.inbox);
  for (const p of new Set([abs, r])) {
    const parts = p.split(path.sep);
    const base = parts[parts.length - 1];
    if (SECRET_BASENAME.test(base) && !SAFE_BASENAME.test(base)) return `secret file (${base})`;
    if (parts.some((s) => SECRET_DIR.has(s))) return 'secret folder';
    if (p === '/etc/shadow' || p.startsWith('/etc/sudoers')) return 'system secret';
    // An allowed root that itself lies inside a protected folder (e.g. the task folder) is exempt from that folder.
    const d = ctx.deny.find((x) => inside(p, x) && !ctx.allow.some((a) => inside(a, x) && inside(p, a)));
    if (d && !incoming) return `protected folder (${path.basename(d) || d})`;
  }
  if (incoming || inside(r, ctx.cwd) || ctx.allow.some((a) => inside(r, a)) || SYSTEM_READ.some((a) => inside(r, a))) return null;
  return 'outside the project folder';
}

const READ_TOOLS = new Set(['Read', 'Glob', 'Grep']);
const PATH_KEYS = ['file_path', 'notebook_path', 'path', 'workdir', 'cwd', 'output', 'directory', 'dir'];
function toolPaths(name, input) {
  const out = [];
  for (const k of PATH_KEYS) if (typeof input?.[k] === 'string') out.push(input[k]);
  if (Array.isArray(input?.files)) for (const f of input.files) if (typeof f?.path === 'string') out.push(f.path);
  if (Array.isArray(input?.references)) out.push(...input.references.filter((x) => typeof x === 'string'));
  if (name === 'Glob' && typeof input?.pattern === 'string' && /^[/~]/.test(input.pattern)) out.push(input.pattern.replace(/[*?[{].*$/, ''));
  if (name === 'Grep' && typeof input?.glob === 'string' && /^[/~]/.test(input.glob)) out.push(input.glob.replace(/[*?[{].*$/, ''));
  return out;
}

const shellWords = (cmd) => String(cmd).split(/[\s"'`;&|<>()=,:]+/).filter(Boolean);
const pathLike = (w) => /^[/~.]/.test(w) || w.includes('/') || SECRET_BASENAME.test(w);

export function evaluate(input, ctx = jailContext(process.env, input?.cwd || process.cwd())) {
  const name = input?.tool_name || '';
  const ti = input?.tool_input || {};
  const deny = (why) => ({ allow: false, message: `Access denied: ${why}. The Vast agent may only work inside its project folder and may not touch secrets.` });
  for (const p of toolPaths(name, ti)) { const why = denyPath(p, ctx, { reading: READ_TOOLS.has(name) }); if (why) return deny(why); }
  if (name === 'Bash' || typeof ti.command === 'string') {
    const cmd = String(ti.command || '');
    if (ENV_DUMP.test(cmd)) return deny('dumping the environment is not allowed');
    if (DYNAMIC_VAR.test(cmd)) return deny('paths built from environment variables are not allowed');
    if (/\b(?:eval|source)\b|\|\s*(?:ba|z|da)?sh\b|base64\s+(?:-d|--decode)/.test(cmd)) return deny('indirect command execution is not allowed');
    for (const w of shellWords(cmd)) {
      if (!pathLike(w)) continue;
      if (/^[\w.-]+$/.test(w) && w !== '..' && !SECRET_BASENAME.test(w)) continue; // plain word or "a.b" is not a path
      const why = denyPath(w, ctx);
      if (why) return deny(why);
    }
  }
  return { allow: true };
}

// ---- (3) sandbox plan: what vast-sandbox.sh shows. Everything not listed is hidden or read-only -----
const HOST_PRIVATE = ['/root', '/home', '/opt', '/srv', '/mnt', '/media', '/boot', '/etc/agy-bot', '/etc/orbit', '/etc/ssh', '/etc/letsencrypt', '/etc/ssl/private',
  '/etc/wireguard', '/etc/docker', '/etc/kubernetes', '/var/lib', '/var/log', '/var/backups', '/var/spool', '/var/www'];
// Command-line toolchains people install into their home. Folders that also hold logins (.cargo itself, .config) are left out.
const HOME_TOOLS = ['.local/bin', '.local/lib', '.nvm', '.volta', '.bun/bin', '.deno/bin', '.cargo/bin', '.rustup', '.pyenv', '.npm-global', 'go/bin', '.cache/ms-playwright', '.gitconfig'];

// Folders a program needs next to its binary: the link's folder, the real one, its lib/, and the package it belongs to.
function programDirs(bin) {
  let target;
  try { target = fs.realpathSync(bin); } catch { return []; }
  const dirs = [path.dirname(bin), path.dirname(target)];
  if (path.basename(path.dirname(target)) === 'bin') dirs.push(path.join(path.dirname(target), '..', 'lib'));
  const modules = target.lastIndexOf('/node_modules/');
  if (modules > 0) dirs.push(target.slice(0, modules + '/node_modules'.length));
  return dirs.map((d) => path.resolve(d));
}
// Claude Code names a project's session folder after its path.
const sessionFolder = (home, cwd) => path.join(home, '.claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));

// stateDir: the jailed agent's own copy of ~/.claude and /tmp. The real ones hold other projects' sessions, settings whose
// hooks run outside the jail, and sockets of the owner's programs.
export function sandboxPlan({ cwd, env = process.env, botDir, dataDir, projectsDir, worktreesDir, inboxDir, stateDir, programs = [process.execPath], socket }) {
  const ctx = jailContext(env, cwd);
  const exists = (p) => { try { fs.statSync(p); return true; } catch { return false; } };
  const common = gitCommonDir(ctx.cwd);
  const listed = (value) => (value || '').split(':').filter(Boolean).map((p) => real(path.resolve(p)));
  const keep = [...new Set([ctx.cwd, common, toolkitTasks(env, ctx.home), ...listed(env.VAST_JAIL_ALLOW)].filter(Boolean))].filter(exists);
  const hideDirs = [...new Set([...HOST_PRIVATE, ctx.home, '/tmp', projectsDir, worktreesDir, dataDir, botDir && path.join(botDir, 'data'), ...listed(env.VAST_JAIL_DENY)]
    .filter(Boolean).filter(exists).map(real))];
  const hideFiles = ['/etc/shadow', '/etc/shadow-', '/etc/gshadow', '/etc/gshadow-', '/etc/sudoers', env.VAST_ENV_FILE, botDir && path.join(botDir, '.env')].filter(Boolean);
  // Secret-named files inside the kept folders (e.g. a project's own .env): shallow scan, no node_modules/.git.
  const stack = keep.map((d) => [d, 0]);
  while (stack.length) {
    const [dir, depth] = stack.pop();
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { if (depth < 3 && !['node_modules', '.git'].includes(e.name)) stack.push([full, depth + 1]); }
      else if (SECRET_BASENAME.test(e.name) && !SAFE_BASENAME.test(e.name)) hideFiles.push(full);
    }
  }
  // The inbox usually sits inside a hidden folder: bring it back read-only (left as is when the project contains it).
  const readOnly = inboxDir && !keep.some((k) => inside(real(inboxDir), k)) ? [inboxDir].filter(exists) : [];
  const covered = (p) => hideDirs.some((d) => inside(p, d));
  // The guard hook and the tools bridge run from the bot's code inside the sandbox; without them every tool call is refused.
  const code = botDir ? ['scripts', 'src', 'package.json'].map((name) => path.join(botDir, name)) : [];
  const runtime = [...new Set([...code, ...HOME_TOOLS.map((name) => path.join(ctx.home, name)), ...programs.flatMap(programDirs), ...(socket ? [socket] : [])])]
    .filter((p) => exists(p) && covered(p) && !keep.some((k) => inside(p, k)));
  const state = stateDir ? [[path.join(stateDir, 'tmp'), '/tmp'], [path.join(stateDir, 'claude'), path.join(ctx.home, '.claude')],
    [path.join(stateDir, 'claude.json'), path.join(ctx.home, '.claude.json')], [sessionFolder(ctx.home, ctx.cwd), sessionFolder(ctx.home, ctx.cwd)]].filter(([from]) => exists(from)) : [];
  // Git runs commands named in these files. Another, unsandboxed git (the owner's, another agent's) must not find the
  // jailed agent's version there; a mount point can be neither rewritten nor swapped for another file.
  const gitDir = common || path.join(ctx.cwd, '.git');
  const own = common ? (() => { try { return real(path.resolve(ctx.cwd, fs.readFileSync(path.join(ctx.cwd, '.git'), 'utf8').match(/^gitdir:\s*(.+)$/m)[1].trim())); } catch { return null; } })() : null;
  const gitFiles = [path.join(gitDir, 'config'), path.join(gitDir, 'config.worktree'), path.join(gitDir, 'hooks'),
    ...(common ? [path.join(ctx.cwd, '.git')] : []), ...(own ? ['commondir', 'gitdir', 'config.worktree'].map((name) => path.join(own, name)) : [])].filter(exists);
  const outside = hideDirs.filter((d) => !keep.some((k) => inside(d, k)));
  const within = hideDirs.filter((d) => keep.some((k) => inside(d, k) && d !== k) && !keep.some((k) => inside(k, d)));
  const short = (a, b) => a.length - b.length; // a parent before what is inside it
  const steps = [
    ...outside.filter((d) => !outside.some((o) => o !== d && inside(d, o))).map((d) => ['hide', d]),
    ...state.map(([from, to]) => ['rw', from, to]),
    ...runtime.sort(short).map((p) => ['ro', p]),
    ...[...keep].sort(short).map((p) => ['rw', p]),
    ...(!common && exists(gitDir) && fs.statSync(gitDir).isDirectory() ? [['rw', gitDir]] : []),
    ...within.sort(short).map((d) => ['hide', d]),
    ...readOnly.map((p) => ['ro', p]),
    ...gitFiles.map((p) => ['ro', p]),
    ...[...new Set(hideFiles)].filter((f) => exists(f) && (!covered(f) || keep.some((k) => inside(f, k)))).map((f) => ['mask', f]),
  ];
  return { keep, readOnly, hideDirs, hideFiles: hideFiles.filter(exists), steps };
}

// The jailed agent's own folders, created once with owner-only rights.
export function prepareSandboxState(stateDir, { env = process.env, cwd }) {
  const home = env.HOME || os.homedir();
  for (const dir of [stateDir, toolkitTasks(env, home), path.join(stateDir, 'tmp'), path.join(stateDir, 'claude'), sessionFolder(home, real(path.resolve(cwd)))]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const config = path.join(stateDir, 'claude.json');
  if (!fs.existsSync(config)) fs.writeFileSync(config, '{}\n', { mode: 0o600 });
  return stateDir;
}
