import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { t } from '../i18n.mjs';
import { gitSync } from './safe-git.mjs';
import { sparseExcludes } from '../bot/project-config.mjs';
import { TOPIC_BRANCH_PREFIX, defaultWorktreesRoot } from '../brand.mjs';

function git(cwd, args, timeout = 10000) {
  return gitSync(cwd, args, { timeout }).trim();
}

// These run on the bot's event loop (status screens, every task start), so the common answers come from the
// filesystem instead of a synchronous `git` child process (a fork of a large Node process takes tens of ms on a busy host).
function commonGitDir(base) {
  const dotgit = path.join(base, '.git');
  const st = fs.statSync(dotgit, { throwIfNoEntry: false });
  if (!st) return null;
  if (st.isDirectory()) return dotgit;
  const gitdir = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotgit, 'utf8'))?.[1]?.trim();
  if (!gitdir) return null;
  const abs = path.resolve(base, gitdir);
  return path.resolve(abs, fs.readFileSync(path.join(abs, 'commondir'), 'utf8').trim());
}

// Changes whenever git adds/removes a worktree or moves any worktree's HEAD (HEAD is rewritten by rename).
function worktreeFingerprint(common) {
  const parts = [];
  const add = (p) => { const s = fs.statSync(p, { throwIfNoEntry: false }); parts.push(s ? `${s.ino}:${s.mtimeMs}:${s.size}` : '-'); };
  add(path.join(common, 'HEAD'));
  const dir = path.join(common, 'worktrees');
  add(dir);
  let names = [];
  try { names = fs.readdirSync(dir).sort(); } catch {}
  for (const name of names) { parts.push(name); add(path.join(dir, name, 'HEAD')); add(path.join(dir, name, 'gitdir')); }
  return parts.join('|');
}

const worktreeCache = new Map();   // base -> { fingerprint, list }

function worktreeListUncached(base) {
  const blocks = git(base, ['worktree', 'list', '--porcelain']).split(/\n\s*\n/);
  return blocks.map((block) => {
    const lines = block.split('\n');
    const dir = lines.find((line) => line.startsWith('worktree '))?.slice(9);
    const ref = lines.find((line) => line.startsWith('branch refs/heads/'));
    if (!dir || !fs.existsSync(dir)) return null;
    return { dir: fs.realpathSync(dir), branch: ref ? ref.slice(18) : '(detached)' };
  }).filter(Boolean);
}

export function worktreeList(base) {
  try {
    let fingerprint = null;
    try { const common = commonGitDir(base); if (common) fingerprint = worktreeFingerprint(common); } catch {}
    const hit = fingerprint && worktreeCache.get(base);
    // A folder removed by hand (without `git worktree prune`) leaves git's record in place: re-check existence.
    if (hit && hit.fingerprint === fingerprint) return hit.list.filter((item) => fs.existsSync(item.dir)).map((item) => ({ ...item }));
    const list = worktreeListUncached(base);
    if (fingerprint) {
      worktreeCache.set(base, { fingerprint, list });
      if (worktreeCache.size > 200) worktreeCache.delete(worktreeCache.keys().next().value);
    }
    return list.map((item) => ({ ...item }));
  } catch { return []; }
}

function headBranch(dir) {
  const dotgit = path.join(dir, '.git');
  const st = fs.statSync(dotgit, { throwIfNoEntry: false });
  if (!st) return null; // a subfolder of a repository: let git find the repository
  let gitdir = dotgit;
  if (!st.isDirectory()) {
    const ref = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotgit, 'utf8'))?.[1]?.trim();
    if (!ref) return null;
    gitdir = path.resolve(dir, ref);
  }
  const head = fs.readFileSync(path.join(gitdir, 'HEAD'), 'utf8').trim();
  const branch = /^ref: refs\/heads\/(.+)$/.exec(head)?.[1];
  if (branch) return branch;
  return /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(head) ? `detached ${head.slice(0, 7)}` : null;
}

export function branchName(dir) {
  try { const fast = headBranch(dir); if (fast) return fast; } catch {}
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
  return defaultWorktreesRoot(process.env);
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
  return path.join(parent, `${branchSlug(branch)}-${randomBytes(3).toString('hex')}`);
}
export const branchSlug = (branch) => branch.replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 48);

/**
 * `git worktree add` honouring the project's sparse list: [add arguments, ...commands to run inside the new folder].
 * The config is read from the main copy, never from the branch being checked out. The main copy keeps all its files.
 */
export function worktreeAddPlan(base, args) {
  const excludes = sparseExcludes(worktreeList(base)[0]?.dir);
  if (!excludes.length) return [['worktree', 'add', ...args]];
  return [['worktree', 'add', '--no-checkout', ...args],
    ['sparse-checkout', 'set', '--no-cone', '/*', ...excludes.map((p) => `!/${p}`)], ['reset', '--hard', '--quiet']];
}
function addWorktree(base, target, args) {
  const [add, ...inside] = worktreeAddPlan(base, args);
  git(base, add, 30000);
  for (const command of inside) git(target, command, 120000);
}

export function headCommit(dir) {
  try { return git(dir, ['rev-parse', '--verify', 'HEAD']); } catch { return null; }
}

const GB = 1024 ** 3;
export const formatGb = (bytes) => `${(bytes / GB).toFixed(bytes < 10 * GB ? 1 : 0)} GB`;

/**
 * Free space where worktrees live. Below `min` no new worktree is created: ORBIT_DISK_MIN_FREE_GB (0 = off),
 * by default 10 GB or a tenth of a small disk.
 */
export function diskRoom({ env = process.env, dir = worktreesRoot(), statfs = fs.statfsSync } = {}) {
  try {
    let probe = path.resolve(dir);
    while (!fs.existsSync(probe) && path.dirname(probe) !== probe) probe = path.dirname(probe);
    const s = statfs(probe);
    const free = s.bavail * s.bsize;
    const total = s.blocks * s.bsize;
    const set = String(env.ORBIT_DISK_MIN_FREE_GB ?? '').trim();
    const min = set && Number(set) >= 0 ? Number(set) * GB : Math.min(10 * GB, total * 0.1);
    return { ok: free >= min, free, total, min };
  } catch { return { ok: true, free: 0, total: 0, min: 0 }; } // unknown is not a reason to stop work
}

export const diskLowText = (room) => t('Low disk space: {free} free, new working copies need at least {min}.', { free: formatGb(room.free), min: formatGb(room.min) });

export function assertDiskRoom(options) {
  const room = diskRoom(options);
  if (!room.ok) throw Object.assign(new Error(diskLowText(room)), { code: 'DISK_LOW', room });
}

export function createTopicWorktree(base, _projectsDir, projectKey) {
  if (!worktreeList(base).length) return null;
  assertDiskRoom();
  const branch = `${TOPIC_BRANCH_PREFIX}${randomBytes(8).toString('hex')}`;
  const target = worktreeDestination(projectKey, branch);
  try {
    addWorktree(base, target, ['-b', branch, target, 'HEAD']);
    return fs.realpathSync(target);
  } catch (err) {
    throw new Error(t('Could not create the topic worktree: {error}', { error: String(err.stderr || err.message).trim().slice(-500) }));
  }
}

// Output that can be produced again. `tmp` is on the list because the brief tells agents to put builds and profiles there.
const REGENERABLE = /(^|\/)(node_modules|\.next|\.nuxt|\.svelte-kit|\.turbo|\.cache|\.parcel-cache|\.vite|\.vercel|dist|build|out|coverage|target|tmp|\.tmp|\.orbit-tmp|test-results|playwright-report|\.playwright-mcp|\.nyc_output|\.pnpm-store|\.venv|venv|__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache|\.gradle|\.dart_tool|\.godot)\/?$|\.tsbuildinfo$|(^|\/)next-env\.d\.ts$|\.pyc$|\.log$|(^|\/)\.DS_Store$/;
export const isRegenerable = (file) => REGENERABLE.test(file);

export function usedByProcess(dir) {
  for (const pid of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(pid)) continue;
    let cwd;
    try { cwd = fs.readlinkSync(`/proc/${pid}/cwd`); } catch { continue; }
    if (cwd === dir || cwd.startsWith(`${dir}${path.sep}`)) return true;
  }
  return false;
}
export const nameList = (list) => list.slice(0, 3).join(', ') + (list.length > 3 ? '…' : '');

export function removeTopicWorktree(base, dir) {
  if (typeof dir === 'string' && path.isAbsolute(dir) && !fs.existsSync(dir)) return null;
  const registered = registeredWorktree(base, dir);
  if (!registered || registered !== dir) return t('the worktree is no longer registered');
  try {
    if (usedByProcess(registered)) return t('the directory is in use by a process');
    const lines = git(registered, ['status', '--porcelain=v1', '--untracked-files=normal', '--ignored']).split('\n').filter(Boolean);
    const tracked = lines.filter((l) => !l.startsWith('?? ') && !l.startsWith('!! '));
    const untracked = lines.filter((l) => l.startsWith('?? ')).map((l) => l.slice(3));
    const precious = lines.filter((l) => l.startsWith('!! ')).map((l) => l.slice(3)).filter((f) => !isRegenerable(f));
    if (tracked.length || untracked.length) {
      return t('there are uncommitted or untracked files: {names}', { names: nameList([...tracked.map((l) => l.slice(3)), ...untracked]) });
    }
    // Regenerable caches (node_modules, build output) never block removal; other ignored files might be local data.
    if (precious.length) return t('there are ignored files that cannot be restored automatically: {names}', { names: nameList(precious) });
    // Submodule contents are not inspected (that would run git with the submodule's own config), so they block removal.
    const submodule = git(registered, ['ls-files', '--stage', '-z']).split('\0').filter((l) => l.startsWith('160000 '))
      .map((l) => l.slice(l.indexOf('\t') + 1)).find((p) => fs.existsSync(path.join(registered, p, '.git')));
    if (submodule) return t('there is a checked-out submodule: {name}', { name: submodule });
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
  assertDiskRoom();
  const target = worktreeDestination(projectKey, branch);
  try {
    if (createNew) {
      git(base, ['fetch', 'origin', 'main'], 30000);
      addWorktree(base, target, ['-b', branch, target, 'origin/main']);
    } else {
      addWorktree(base, target, [target, branch]);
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
