// Git calls the bot itself makes inside project folders. An agent can write there (a sandboxed one too), and git runs
// commands named in the repository's own config: fsmonitor, hooks, external diff, textconv, filters, sshCommand.
// Without these switches a planted `.git/config` would run with the bot's rights, outside the agent's sandbox.
import { execFile, execFileSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const FIXED = ['core.fsmonitor=false', 'core.hooksPath=/dev/null', 'log.showSignature=false', 'gc.auto=0', 'maintenance.auto=false', 'protocol.ext.allow=never']
  .flatMap(value => ['-c', value]);
// A submodule is a repository of its own: `git status`/`diff` would start a second git there without our -c switches.
const FLAGS = {
  status: ['--ignore-submodules=dirty'],
  diff: ['--no-ext-diff', '--no-textconv', '--ignore-submodules=dirty'],
  log: ['--no-ext-diff', '--no-textconv'],
  fetch: ['--no-recurse-submodules'],
};

// Strict: the repository config is written by an agent that must not reach the bot's rights (VAST_JAIL=1).
// Then the command-running keys set in the repository are replaced by the owner's global value (or git's default).
// Off by default: otherwise every agent already runs with the bot's rights, and repository-local git-crypt, git-lfs
// or a deploy key in core.sshCommand are ordinary setups.
let strict = false;
export const strictRepoConfig = on => { strict = on === true; };
const COMMAND_KEYS = '^(filter\\..*\\.(clean|smudge|process|required)|core\\.(sshcommand|askpass|alternaterefscommand)|credential\\.(.*\\.)?helper|remote\\..*\\.(uploadpack|vcs)|gpg\\.(.*\\.)?program)$';
const DEFAULTS = [[/^core\.sshcommand$/i, 'ssh'], [/^remote\..*\.uploadpack$/i, 'git-upload-pack'], [/^core\.alternaterefscommand$/i, 'true']];
const TRANSPORT = ['protocol.allow=never', 'protocol.https.allow=always', 'protocol.ssh.allow=always', 'protocol.file.allow=never', 'protocol.git.allow=never']
  .flatMap(value => ['-c', value]);

// Output of `git config --show-scope -z --get-regexp`: scope NUL key LF value NUL ...
export function repoOverrides(listing) {
  const parts = String(listing).split('\0');
  const own = new Set(), trusted = new Map();
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const at = parts[i + 1].indexOf('\n');
    const key = at < 0 ? parts[i + 1] : parts[i + 1].slice(0, at);
    if (['local', 'worktree'].includes(parts[i])) own.add(key);
    else if (['global', 'system'].includes(parts[i])) trusted.set(key, [...(trusted.get(key) || []), at < 0 ? 'true' : parts[i + 1].slice(at + 1)]);
  }
  return [...own].flatMap(key => {
    const fallback = DEFAULTS.find(([re]) => re.test(key))?.[1] ?? '';
    // The empty value resets a list (credential.helper) and disables a single command (filter.x.clean).
    const values = trusted.has(key) ? (fallback ? trusted.get(key) : ['', ...trusted.get(key)]) : [fallback];
    return values.flatMap(value => ['-c', `${key}=${value}`]);
  });
}

const flagged = ([command, ...rest]) => [command, ...(FLAGS[command] || []), ...rest];
const listArgs = ['config', '--show-scope', '-z', '--get-regexp', COMMAND_KEYS];
const strictPrefix = listing => [...repoOverrides(listing), ...TRANSPORT];
const none = error => { if (error.code !== 1 && error.status !== 1) throw error; return ''; }; // exit 1: no such keys

export function gitSync(cwd, args, options = {}) {
  const opts = { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options };
  let extra = [];
  if (strict) {
    let listing;
    try { listing = execFileSync('git', ['-C', cwd, ...FIXED, ...listArgs], opts); } catch (error) { listing = none(error); }
    extra = strictPrefix(listing);
  }
  return execFileSync('git', ['-C', cwd, ...FIXED, ...extra, ...flagged(args)], opts);
}

export async function git(cwd, args, options = {}) {
  const opts = { encoding: 'utf8', ...options };
  let extra = [];
  if (strict) extra = strictPrefix(await execFileAsync('git', ['-C', cwd, ...FIXED, ...listArgs], opts).then(r => r.stdout, none));
  return (await execFileAsync('git', ['-C', cwd, ...FIXED, ...extra, ...flagged(args)], opts)).stdout;
}

// A long git command judged by its progress, not by a fixed deadline: it is stopped only after `stallMs` without a new line
// of progress (or `maxMs` in all). onProgress gets the last percentage git printed. Rejects like execFile: { code, stderr, stalled }.
export async function gitProgress(cwd, args, { stallMs = 120_000, maxMs = 30 * 60_000, onProgress = () => {}, bin = 'git' } = {}) {
  let extra = [];
  if (strict) extra = strictPrefix(await execFileAsync('git', ['-C', cwd, ...FIXED, ...listArgs], { encoding: 'utf8' }).then(r => r.stdout, none));
  return new Promise((resolve, reject) => {
    const child = spawn(bin, ['-C', cwd, ...FIXED, ...extra, ...flagged(args)], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '', stalled = false, quiet;
    const stop = () => { stalled = true; child.kill('SIGTERM'); setTimeout(() => child.kill('SIGKILL'), 5000).unref(); };
    const alive = () => { clearTimeout(quiet); quiet = setTimeout(stop, stallMs); };
    const limit = setTimeout(stop, maxMs);
    alive();
    const end = error => {
      clearTimeout(quiet);
      clearTimeout(limit);
      if (error) reject(Object.assign(error, { stderr, stalled })); else resolve();
    };
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => {
      if (!stalled) alive();
      stderr = (stderr + chunk).slice(-4000);
      const percent = [...chunk.matchAll(/(\d{1,3})%/g)].at(-1);
      if (percent) onProgress(Number(percent[1]));
    });
    child.on('error', end);
    child.on('close', code => end(code === 0 ? null : Object.assign(new Error(stalled ? 'git made no progress' : `git exited with code ${code}`), { code })));
  });
}
