import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { t } from '../i18n.mjs';

function git(cwd, args, timeout = 10000) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

export function worktreeList(base) {
  try {
    const blocks = git(base, ['worktree', 'list', '--porcelain']).split(/\n\s*\n/);
    return blocks.map((block) => {
      const lines = block.split('\n');
      const dir = lines.find((line) => line.startsWith('worktree '))?.slice(9);
      const ref = lines.find((line) => line.startsWith('branch refs/heads/'));
      if (!dir || !fs.existsSync(dir)) return null;
      return { dir: fs.realpathSync(dir), branch: ref ? ref.slice(18) : '(detached)' };
    }).filter(Boolean);
  } catch { return []; }
}

export function branchName(dir) {
  try { return git(dir, ['symbolic-ref', '--quiet', '--short', 'HEAD']); }
  catch {
    try { return `detached ${git(dir, ['rev-parse', '--short', 'HEAD'])}`; }
    catch { return '—'; }
  }
}

export function localBranches(base) {
  try { return git(base, ['for-each-ref', '--sort=-committerdate', '--format=%(refname:short)', 'refs/heads']).split('\n').filter(Boolean); }
  catch { return []; }
}

export function registeredWorktree(base, candidate) {
  if (!candidate || typeof candidate !== 'string' || !path.isAbsolute(candidate)) return null;
  try {
    const real = fs.realpathSync(candidate);
    return worktreeList(base).some((item) => item.dir === real) ? real : null;
  } catch { return null; }
}

function validBranch(base, name) {
  if (typeof name !== 'string' || name.length > 100 || !/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(name)) throw new Error(t('Invalid branch name.'));
  try { git(base, ['check-ref-format', '--branch', name]); }
  catch { throw new Error(t('Git does not accept this branch name.')); }
  return name;
}

// Managed worktrees live outside the projects directory so they never show up as projects.
export function worktreesRoot() {
  return process.env.AGY_WORKTREES_DIR || path.join(process.env.HOME || os.homedir(), '.local', 'share', 'agy', 'worktrees');
}

/** True for a directory that is a linked git worktree (its .git is a file pointing into .git/worktrees). */
export function isLinkedWorktreeDir(dir) {
  try {
    const gitPath = path.join(dir, '.git');
    if (!fs.statSync(gitPath).isFile()) return false;
    return /\/worktrees\//.test(fs.readFileSync(gitPath, 'utf8'));
  } catch { return false; }
}

function worktreeDestination(projectKey, branch) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(projectKey)) throw new Error(t('Invalid project.'));
  const parent = path.join(worktreesRoot(), projectKey);
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const slug = branch.replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 48);
  return path.join(parent, `${slug}-${randomBytes(3).toString('hex')}`);
}

export function createTopicWorktree(base, _projectsDir, projectKey) {
  if (!worktreeList(base).length) return null;
  const branch = `agy/topic-${randomBytes(8).toString('hex')}`;
  const target = worktreeDestination(projectKey, branch);
  try {
    git(base, ['worktree', 'add', '-b', branch, target, 'HEAD'], 30000);
    return fs.realpathSync(target);
  } catch (err) {
    throw new Error(t('Could not create the topic worktree: {error}', { error: String(err.stderr || err.message).trim().slice(-500) }));
  }
}

const REGENERABLE = /(^|\/)(node_modules|\.next|\.nuxt|\.svelte-kit|\.turbo|\.cache|\.parcel-cache|\.vercel|dist|build|out|coverage|target|\.venv|venv|__pycache__|\.pytest_cache|\.mypy_cache|\.gradle|\.dart_tool)\/?$|\.tsbuildinfo$|(^|\/)next-env\.d\.ts$|\.pyc$|\.log$|(^|\/)\.DS_Store$/;

export function removeTopicWorktree(base, dir) {
  if (typeof dir === 'string' && path.isAbsolute(dir) && !fs.existsSync(dir)) return null;
  const registered = registeredWorktree(base, dir);
  if (!registered || registered !== dir) return t('the worktree is no longer registered');
  try {
    for (const pid of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(pid)) continue;
      let cwd;
      try { cwd = fs.readlinkSync(`/proc/${pid}/cwd`); } catch { continue; }
      if (cwd === registered || cwd.startsWith(`${registered}${path.sep}`)) return t('the directory is in use by a process');
    }
    const lines = git(registered, ['status', '--porcelain=v1', '--untracked-files=normal', '--ignored']).split('\n').filter(Boolean);
    const tracked = lines.filter((l) => !l.startsWith('?? ') && !l.startsWith('!! '));
    const untracked = lines.filter((l) => l.startsWith('?? ')).map((l) => l.slice(3));
    const precious = lines.filter((l) => l.startsWith('!! ')).map((l) => l.slice(3)).filter((f) => !REGENERABLE.test(f));
    const names = (list) => list.slice(0, 3).join(', ') + (list.length > 3 ? '…' : '');
    if (tracked.length || untracked.length) {
      return t('there are uncommitted or untracked files: {names}', { names: names([...tracked.map((l) => l.slice(3)), ...untracked]) });
    }
    // Regenerable caches (node_modules, build output) never block removal; other ignored files might be local data.
    if (precious.length) return t('there are ignored files that cannot be restored automatically: {names}', { names: names(precious) });
    git(base, ['worktree', 'remove', '--force', registered], 30000);
    return null;
  } catch (err) {
    return t('Git refused to remove it: {error}', { error: String(err.stderr || err.message).trim().slice(-300) });
  }
}

export function selectBranch(base, _projectsDir, projectKey, branch, createNew = false) {
  validBranch(base, branch);
  const listed = worktreeList(base).find((item) => item.branch === branch);
  if (listed) {
    if (createNew) throw new Error(t('The branch is already open in {dir}. Pick it from the list.', { dir: listed.dir }));
    return listed.dir;
  }
  const exists = localBranches(base).includes(branch);
  if (createNew && exists) throw new Error(t('That branch already exists. Pick it from the list.'));
  if (!createNew && !exists) throw new Error(t('Branch not found. For a new branch choose "New branch + worktree".'));
  const target = worktreeDestination(projectKey, branch);
  try {
    if (createNew) {
      git(base, ['fetch', 'origin', 'main'], 30000);
      git(base, ['worktree', 'add', '-b', branch, target, 'origin/main'], 30000);
    } else {
      git(base, ['worktree', 'add', target, branch], 30000);
    }
    return fs.realpathSync(target);
  } catch (err) {
    throw new Error(t('Could not create the worktree: {error}', { error: String(err.stderr || err.message).trim().slice(-500) }));
  }
}

/** Default remote branch name (e.g. "main"), or null. */
function defaultRemoteBranch(base) {
  try { return git(base, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']).replace(/^origin\//, ''); }
  catch {
    for (const name of ['main', 'master']) {
      try { git(base, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${name}`]); return name; } catch {}
    }
    return null;
  }
}

/** True when the branch tip is already contained in origin's default branch. */
export function isMergedIntoDefault(base, branch) {
  const def = defaultRemoteBranch(base);
  if (!def || !branch || branch.startsWith('(')) return false;
  try { git(base, ['merge-base', '--is-ancestor', `refs/heads/${branch}`, `refs/remotes/origin/${def}`]); return true; }
  catch { return false; }
}

/** Milliseconds since the worktree was last touched (dir, index or HEAD). */
export function worktreeIdleMs(dir, now = Date.now()) {
  let newest = 0;
  const touch = (p) => { try { newest = Math.max(newest, fs.statSync(p).mtimeMs); } catch {} };
  touch(dir);
  try {
    const gitdir = fs.readFileSync(path.join(dir, '.git'), 'utf8').match(/^gitdir:\s*(.+)$/m)?.[1]?.trim();
    if (gitdir) { touch(path.join(gitdir, 'index')); touch(path.join(gitdir, 'HEAD')); }
  } catch {}
  return newest ? now - newest : Infinity;
}

const AUTO_BRANCH = /^agy\/topic-[0-9a-f]{16}$/;

/**
 * Remove idle managed worktrees (under worktreesRoot) that nothing references and that hold no work.
 * keep: Set of dirs to skip. Returns { removed: [{dir, branch}], skipped: [{dir, reason}] }.
 */
export function sweepWorktrees(base, { keep = new Set(), idleMs = 6 * 3600e3, now = Date.now(), scope = 'managed' } = {}) {
  const removed = [];
  const skipped = [];
  let root = null;
  try { root = fs.realpathSync(worktreesRoot()); } catch {}
  if (scope === 'managed' && !root) return { removed, skipped };
  let mainDir = null;
  try { mainDir = fs.realpathSync(base); } catch {}
  for (const tree of worktreeList(base)) {
    const managed = Boolean(root) && tree.dir.startsWith(root + path.sep);
    if (tree.dir === mainDir || keep.has(tree.dir) || (scope === 'managed') !== managed) continue;
    if (worktreeIdleMs(tree.dir, now) < idleMs) continue;
    if (scope === 'foreign') {
      // Worktrees we did not create: only touch them when every commit is already on a remote.
      let local = 1;
      try { local = Number(git(base, ['rev-list', '--count', `refs/heads/${tree.branch}`, '--not', '--remotes'])); } catch {}
      if (tree.branch.startsWith('(') || local !== 0) { skipped.push({ dir: tree.dir, reason: t('there are commits that are not on the remote') }); continue; }
    }
    const reason = removeTopicWorktree(base, tree.dir);
    if (reason) { skipped.push({ dir: tree.dir, reason }); continue; }
    removed.push({ dir: tree.dir, branch: tree.branch });
    // Auto-named topic branches that are fully merged carry no information: drop them with the worktree.
    if (AUTO_BRANCH.test(tree.branch) && isMergedIntoDefault(base, tree.branch)) {
      try { git(base, ['branch', '-D', tree.branch]); } catch {}
    }
  }
  try { git(base, ['worktree', 'prune']); } catch {}
  return { removed, skipped };
}
