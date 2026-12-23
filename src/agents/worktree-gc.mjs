// Life of a worktree after `git worktree add`: dependencies come from the main copy as hard links, scratch goes to its own
// tmp folder, a finished clean worktree is removed (the branch stays) and is put back when its session continues.
// Everything here is asynchronous: status, copy and removal of a large tree must not hold the bot's event loop.
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { t } from '../i18n.mjs';
import { git as safeGit } from './safe-git.mjs';
import { AUTO_TOPIC_BRANCH } from '../brand.mjs';
import {
  assertDiskRoom, branchSlug, inWorktreeLine, isMergedIntoDefault, isRegenerable, localBranches, nameList, registeredWorktree, usedByProcess, worktreeAddPlan, worktreeIdleMs,
  worktreeList, worktreesRoot,
} from './git-workspaces.mjs';

const run = promisify(execFile);
const fsp = fs.promises;
const MIN = 60_000;
// --no-optional-locks: a status check must not rewrite the index, its mtime is what "idle" is measured by.
function git(cwd, args, timeout = MIN) {
  return safeGit(cwd, args, { timeout, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } });
}
const gitError = (err) => String(err.stderr || err.message).trim().slice(-300);
const lstat = (file) => fs.lstatSync(file, { throwIfNoEntry: false });

// One operation per folder at a time: a task never starts in a folder that is being removed.
const locks = new Map();
async function locked(dir, work) {
  while (locks.has(dir)) await locks.get(dir).catch(() => {});
  const job = work();
  locks.set(dir, job);
  try { return await job; } finally { locks.delete(dir); }
}

/** The worktree's private folder in .git/worktrees: git removes it together with the worktree and never shows it in status. */
function adminDir(dir) {
  try {
    const ref = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(path.join(dir, '.git'), 'utf8'))?.[1]?.trim();
    return ref ? path.resolve(dir, ref) : null;
  } catch { return null; }
}
const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };

// ---------- is it safe to remove ----------

const COMPARE_FILES = 2000, COMPARE_BYTES = 64 * 1024 * 1024;
/** True when an ignored file or folder is byte for byte the same in the main copy (a copied .env, synced assets). */
async function sameAsMain(dir, main, rel) {
  let files = 0, bytes = 0;
  const walk = async (name) => {
    const a = lstat(path.join(dir, name)), b = lstat(path.join(main, name));
    if (!a || a.isSymbolicLink()) return true;
    if (a.isDirectory()) {
      for (const entry of await fsp.readdir(path.join(dir, name))) if (!await walk(path.join(name, entry))) return false;
      return true;
    }
    if (!a.isFile() || !b?.isFile() || a.size !== b.size) return false;
    if (a['dev'] === b['dev'] && a.ino === b.ino) return true; // already the same file
    if (++files > COMPARE_FILES || (bytes += a.size) > COMPARE_BYTES) return false;
    const [x, y] = await Promise.all([fsp.readFile(path.join(dir, name)), fsp.readFile(path.join(main, name))]);
    return x.equals(y);
  };
  try { return await walk(rel.replace(/\/$/, '')); } catch { return false; }
}

/**
 * What removing this worktree would lose. state: clean | busy | dirty (uncommitted work) | local (ignored files that may be
 * data) | detached (commits no branch holds) | error. Anything but "clean" is kept.
 */
export async function inspectWorktree(base, dir) {
  const registered = registeredWorktree(base, dir);
  if (!registered || registered !== dir) return { state: 'error', reason: t('the worktree is no longer registered') };
  try {
    if (usedByProcess(dir)) return { state: 'busy', reason: t('the directory is in use by a process') };
    const admin = adminDir(dir);
    if (!admin) return { state: 'error', reason: t('the worktree is no longer registered') };
    if (['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'BISECT_LOG'].some((f) => fs.existsSync(path.join(admin, f)))) {
      return { state: 'dirty', reason: t('an unfinished merge or rebase') };
    }
    const entries = (await git(dir, ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=normal', '--ignored=traditional'])).split('\0').filter(Boolean);
    const work = entries.filter((l) => !l.startsWith('!! ')).map((l) => l.slice(3));
    if (work.length) return { state: 'dirty', reason: t('there are uncommitted or untracked files: {names}', { names: nameList(work) }) };
    let scratch = [];
    try { scratch = (await git(base, ['config', '--get-all', 'orbit.scratch'])).split('\n').map((l) => l.trim().replace(/\/$/, '')).filter(Boolean); } catch {}
    const main = worktreeList(base)[0]?.dir;
    const local = [];
    for (const rel of entries.filter((l) => l.startsWith('!! ')).map((l) => l.slice(3))) {
      const name = rel.replace(/\/$/, '');
      if (isRegenerable(rel) || scratch.some((p) => name === p || name.startsWith(`${p}/`))) continue;
      if (lstat(path.join(dir, name))?.isSymbolicLink() || (main && await sameAsMain(dir, main, rel))) continue;
      local.push(rel);
    }
    // Submodule contents are not inspected (that would run git with the submodule's own config), so they block removal.
    const submodule = (await git(dir, ['ls-files', '--stage', '-z'])).split('\0').filter((l) => l.startsWith('160000 '))
      .map((l) => l.slice(l.indexOf('\t') + 1)).find((p) => fs.existsSync(path.join(dir, p, '.git')));
    if (submodule) return { state: 'local', reason: t('there is a checked-out submodule: {name}', { name: submodule }) };
    if (local.length) return { state: 'local', reason: t('there are ignored files that cannot be restored automatically: {names}', { names: nameList(local) }) };
    if (!fs.readFileSync(path.join(admin, 'HEAD'), 'utf8').startsWith('ref: ') &&
        !(await git(dir, ['for-each-ref', '--count=1', '--contains', 'HEAD', 'refs/heads', 'refs/remotes', 'refs/tags'])).trim()) {
      return { state: 'detached', reason: t('there are commits outside any branch') };
    }
    return { state: 'clean', reason: null };
  } catch (err) {
    return { state: 'error', reason: t('Git refused to remove it: {error}', { error: gitError(err) }) };
  }
}

/** Remove a clean worktree; the branch stays. kept() is asked right before the removal: a task may have arrived meanwhile. */
export function reclaimWorktree(base, dir, { kept = () => false } = {}) {
  return locked(dir, async () => {
    const branch = worktreeList(base).find((item) => item.dir === dir)?.branch || null;
    const verdict = await inspectWorktree(base, dir);
    if (verdict.state !== 'clean') return { removed: false, branch, ...verdict };
    try {
      const head = (await git(dir, ['rev-parse', 'HEAD'])).trim();
      if (kept()) return { removed: false, branch, state: 'busy', reason: t('the task is still running') };
      await git(base, ['worktree', 'remove', '--force', dir], 15 * MIN);
      return { removed: true, branch, head, state: 'clean', reason: null };
    } catch (err) {
      return { removed: false, branch, state: 'error', reason: t('Git refused to remove it: {error}', { error: gitError(err) }) };
    }
  });
}

/**
 * Put a removed worktree back at the same path (CLI sessions are bound to their folder). Returns the folder.
 * When the branch is gone or open elsewhere, the same commit is checked out. Throws with code DISK_LOW when there is no room.
 */
export function restoreWorktree(base, dir, { branch = null, head = null }) {
  return locked(dir, async () => {
    if (registeredWorktree(base, dir) === dir) return dir;
    if (lstat(dir)) throw new Error(t('Could not create the worktree: {error}', { error: `${dir} exists` }));
    assertDiskRoom();
    const named = Boolean(branch) && !branch.startsWith('(');
    const exists = named && await git(base, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).then(() => true, () => false);
    const add = (...args) => inWorktreeLine(async () => {
      const [first, ...inside] = worktreeAddPlan(base, args);
      await git(base, first, 10 * MIN);
      for (const command of inside) await git(dir, command, 10 * MIN);
    });
    try {
      await fsp.mkdir(path.dirname(dir), { recursive: true, mode: 0o700 });
      await git(base, ['worktree', 'prune']);
      if (exists) {
        try { await add(dir, branch); } catch (err) { if (!head || lstat(dir)) throw err; await add('--detach', dir, head); }
      } else if (named && AUTO_TOPIC_BRANCH.test(branch)) await add('-b', branch, dir, head || 'HEAD'); // the janitor deletes merged auto-named branches
      else if (head) await add('--detach', dir, head);
      else throw new Error(t('Branch not found. For a new branch choose "New branch + worktree".'));
      return fs.realpathSync(dir);
    } catch (err) { throw new Error(t('Could not create the worktree: {error}', { error: gitError(err) })); }
  });
}

/**
 * How to bring back a managed worktree that no longer exists: the removal record, else the branch its folder name stands for
 * (worktrees removed before records were kept). Null for anything that is not a missing worktree of this project.
 */
export function reclaimedWorktree(base, projectKey, dir, records = {}) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir) || lstat(dir)) return null;
  try { if (path.dirname(dir) !== path.join(fs.realpathSync(worktreesRoot()), projectKey)) return null; } catch { return null; }
  if (records[dir]) return records[dir];
  const name = /^(.+)-[0-9a-f]{6}$/.exec(path.basename(dir))?.[1];
  if (!name || !worktreeList(base).length) return null;
  const found = localBranches(base).filter((branch) => branchSlug(branch) === name);
  if (found.length === 1) return { branch: found[0], head: null };
  const topic = /^(orbit|agy)-topic-([0-9a-f]{16})$/.exec(name); // a merged topic branch is deleted with its worktree
  return !found.length && topic ? { branch: `${topic[1]}/topic-${topic[2]}`, head: null } : null;
}

/** Resolves when no removal or restore is running in this folder. */
export const worktreeSettled = async (dir) => { while (locks.has(dir)) await locks.get(dir).catch(() => {}); };

/**
 * Remove idle managed worktrees (under worktreesRoot) that nothing references and that hold no work.
 * keep: Set of dirs, or a function asked again right before each removal. Returns { removed: [{dir, branch}], skipped: [{dir, reason}] }.
 */
export async function sweepWorktrees(base, { keep = new Set(), idleMs = 6 * 3600e3, now = Date.now(), scope = 'managed' } = {}) {
  const kept = typeof keep === 'function' ? keep : (dir) => keep.has(dir);
  const removed = [];
  const skipped = [];
  let root = null;
  try { root = fs.realpathSync(worktreesRoot()); } catch {}
  if (scope === 'managed' && !root) return { removed, skipped };
  let mainDir = null;
  try { mainDir = fs.realpathSync(base); } catch {}
  for (const tree of worktreeList(base)) {
    const managed = Boolean(root) && tree.dir.startsWith(root + path.sep);
    if (tree.dir === mainDir || kept(tree.dir) || (scope === 'managed') !== managed) continue;
    if (worktreeIdleMs(tree.dir, now) < idleMs) continue;
    if (scope === 'foreign') {
      // Worktrees we did not create: only touch them when every commit is already on a remote.
      let local = 1;
      try { local = Number(await git(base, ['rev-list', '--count', `refs/heads/${tree.branch}`, '--not', '--remotes'])); } catch {}
      if (tree.branch.startsWith('(') || local !== 0) { skipped.push({ dir: tree.dir, reason: t('there are commits that are not on the remote') }); continue; }
    }
    const result = await reclaimWorktree(base, tree.dir, { kept: () => kept(tree.dir) });
    if (!result.removed) { skipped.push({ dir: tree.dir, reason: result.reason }); continue; }
    removed.push({ dir: tree.dir, branch: tree.branch, head: result.head });
    // Auto-named topic branches that are fully merged carry no information: drop them with the worktree.
    if (AUTO_TOPIC_BRANCH.test(tree.branch) && isMergedIntoDefault(base, tree.branch)) await git(base, ['branch', '-D', tree.branch]).catch(() => {});
  }
  await git(base, ['worktree', 'prune']).catch(() => {});
  return { removed, skipped };
}

/** Disk usage of a folder in bytes, or null when it takes too long to count. */
export async function folderSize(dir, timeout = 20_000) {
  try { return Number((await run('du', ['-sk', dir], { encoding: 'utf8', timeout })).stdout.split('\t')[0]) * 1024 || null; } catch { return null; }
}

// ---------- dependencies ----------

// Every command reads the package manager's shared cache first.
const LOCKS = [
  ['pnpm-lock.yaml', 'pnpm install --frozen-lockfile --prefer-offline'], ['yarn.lock', 'yarn install --frozen-lockfile --prefer-offline'],
  ['bun.lock', 'bun install --frozen-lockfile'], ['bun.lockb', 'bun install --frozen-lockfile'],
  ['npm-shrinkwrap.json', 'npm ci --prefer-offline --no-audit --no-fund'], ['package-lock.json', 'npm ci --prefer-offline --no-audit --no-fund'],
];
const same = (a, b) => { try { return fs.readFileSync(a).equals(fs.readFileSync(b)); } catch { return false; } };

/** Is node_modules of the main copy really what the lock file says? Unknown layouts count as yes. */
function installedMatches(modules, lockFile) {
  if (/(package-lock|npm-shrinkwrap)\.json$/.test(lockFile)) {
    const have = readJson(path.join(modules, '.package-lock.json'))?.packages, want = readJson(lockFile)?.packages;
    if (!have || !want) return true;
    return Object.entries(have).every(([key, { link, version }]) => link || want[key]?.version === version) &&
      Object.entries(want).every(([key, { link, optional, devOptional, peer }]) => !key.includes('node_modules/') || link || optional || devOptional || peer || key in have);
  }
  const pnpm = path.join(modules, '.pnpm', 'lock.yaml');
  return !lockFile.endsWith('pnpm-lock.yaml') || !fs.existsSync(pnpm) || same(pnpm, lockFile);
}

// Dot folders in node_modules are tool caches (often larger than the packages); only these hold packages.
const PACKAGE_DIRS = new Set(['.bin', '.pnpm', '.store', '.bun']);
/**
 * Hard-link the packages. Not a symlink: `npm ci` inside a symlinked node_modules empties the main copy, and workspace links
 * would lead to the main copy's sources. Package managers replace files instead of rewriting them, so the main copy stays intact;
 * their own state files (.package-lock.json and so on) are rewritten in place and are therefore real copies.
 */
async function linkModules(from, to) {
  await fsp.mkdir(to);
  const entries = await fsp.readdir(from, { withFileTypes: true });
  const names = entries.filter((e) => !e.name.startsWith('.') || PACKAGE_DIRS.has(e.name)).map((e) => path.join(from, e.name));
  for (let i = 0; i < names.length; i += 500) await run('cp', ['-al', ...names.slice(i, i + 500), to], { timeout: 3 * MIN });
  for (const e of entries) if (e.isFile() && e.name.startsWith('.')) await fsp.copyFile(path.join(from, e.name), path.join(to, e.name));
  const pnpm = path.join('.pnpm', 'lock.yaml');
  if (lstat(path.join(to, pnpm))) { await fsp.rm(path.join(to, pnpm)); await fsp.copyFile(path.join(from, pnpm), path.join(to, pnpm)); }
}

async function linkDependencies(main, dir) {
  const linked = [], install = new Map();
  const files = (await git(dir, ['ls-files', '-z', '--', 'package.json', '*/package.json'])).split('\0')
    .filter((f) => f && !f.includes('node_modules/') && fs.existsSync(path.join(dir, f))).slice(0, 300);
  const lockOf = (rel) => {
    for (let at = rel; ; at = path.dirname(at)) {
      const hit = LOCKS.find(([name]) => fs.existsSync(path.join(dir, at, name)));
      if (hit) return { at, file: path.join(at, hit[0]), command: hit[1] };
      if (at === '.') return null;
    }
  };
  const usable = new Map();
  for (const rel of files.map((f) => path.dirname(f))) {
    const lock = lockOf(rel), to = path.join(dir, rel, 'node_modules'), from = path.join(main, rel, 'node_modules');
    if (!lock || lstat(to)) continue;
    if (!usable.has(lock.at)) {
      const root = path.join(main, lock.at, 'node_modules');
      usable.set(lock.at, same(path.join(main, lock.file), path.join(dir, lock.file)) && Boolean(lstat(root)?.isDirectory()) && installedMatches(root, path.join(dir, lock.file)));
    }
    if (!usable.get(lock.at)) { install.set(lock.at, lock.command); continue; }
    if (!lstat(from)?.isDirectory()) continue; // a workspace package without its own node_modules
    if (!await git(dir, ['check-ignore', '-q', path.join(rel, 'node_modules', 'x')]).then(() => true, () => false)) continue; // would show up as untracked files
    try { await linkModules(from, to); linked.push(rel); }
    catch { await fsp.rm(to, { recursive: true, force: true }); install.set(lock.at, lock.command); } // another disk, no cp -l
  }
  return { linked, install: [...install].map(([at, command]) => ({ dir: at, command })) };
}

/** A scratch folder git does not see. It is not TMPDIR: socket paths inside a worktree would exceed the system limit. */
async function scratchDir(dir) {
  const ignored = (name) => git(dir, ['check-ignore', '-q', `${name}/x`]).then(() => true, () => false);
  let name = 'tmp';
  let hidden = await ignored(name);
  if (!hidden && (lstat(path.join(dir, name)) || (await git(dir, ['ls-files', '--', name])).trim())) { name = '.orbit-tmp'; hidden = await ignored(name); }
  await fsp.mkdir(path.join(dir, name), { recursive: true });
  if (!hidden) await fsp.writeFile(path.join(dir, name, '.gitignore'), '*\n');
  return name;
}

/** Once per worktree: link dependencies and create the scratch folder. Returns { tmp, linked, install } or null for other folders. */
export async function prepareWorktree(base, dir) {
  const admin = adminDir(dir), main = worktreeList(base)[0]?.dir;
  if (!admin || !main || main === dir) return null;
  return locked(dir, async () => {
    const file = path.join(admin, 'orbit.json');
    const done = readJson(file);
    if (done?.ready) return done;
    // An interrupted run left half-linked folders: start them over.
    for (const rel of done?.started || []) await fsp.rm(path.join(dir, rel, 'node_modules'), { recursive: true, force: true });
    const missing = (await git(dir, ['ls-files', '-z', '--', 'package.json', '*/package.json'])).split('\0').filter((f) => f && !f.includes('node_modules/') && fs.existsSync(path.join(dir, f)))
      .map((f) => path.dirname(f)).filter((rel) => !lstat(path.join(dir, rel, 'node_modules')));
    await fsp.writeFile(file, JSON.stringify({ started: missing }));
    const excluded = await git(dir, ['sparse-checkout', 'list']).then((out) => out.split('\n').filter((l) => l.startsWith('!/')).map((l) => l.slice(2)), () => []);
    const info = { ready: true, tmp: await scratchDir(dir), excluded, ...await linkDependencies(main, dir) };
    await fsp.writeFile(file, JSON.stringify(info));
    return info;
  });
}

/** What the agent has to know about its worktree. */
export function worktreeBrief(info) {
  if (!info) return '';
  const at = (rel) => (rel === '.' ? 'node_modules' : `${rel}/node_modules`);
  return [
    t('This folder is a temporary worktree: after the session it is removed if there are no uncommitted changes (the branch stays). Commit everything that must survive.'),
    t('Put builds, profiles, recordings, downloads and other bulky output in {tmp}/ inside this folder: git ignores it and it is deleted with the worktree. Do not write them to /tmp or next to the project.', { tmp: info.tmp }),
    info.excluded?.length ? t("Not checked out here to save disk space (still in git): {paths}. If the task needs one of them: git sparse-checkout add '/<path>/'. Do not copy it from the main copy.", { paths: nameList(info.excluded) }) : '',
    info.linked.length ? t('Dependencies are ready: {dirs} is hard-linked to the main copy. Do not edit files inside it by hand; change dependencies only with the package manager. Never replace it with a symlink.', { dirs: nameList(info.linked.map(at)) }) : '',
    ...info.install.slice(0, 5).map(({ dir, command }) => t('Dependencies in {dir} are not linked (the lock file differs or the main copy has none). If you need them: {command}', { dir: dir === '.' ? './' : dir, command })),
  ].filter(Boolean).join(' ');
}
