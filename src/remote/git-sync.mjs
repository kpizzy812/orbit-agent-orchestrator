// Master side of the code exchange with a session host: plain git over ssh, started by the master only.
// The state of a worktree (HEAD plus uncommitted files) is one snapshot commit under refs/orbit/*, never on a branch.
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { secretLookingFile } from '../bot/agent-artifacts.mjs';

// Must stay identical to snapshot() in runner/session-host.sh: the same content gives the same commit id on both sides.
const SNAPSHOT = { message: 'orbit workspace snapshot', env: Object.fromEntries(['AUTHOR', 'COMMITTER'].flatMap(who => [
  [`GIT_${who}_NAME`, 'orbit'], [`GIT_${who}_EMAIL`, 'orbit@localhost'], [`GIT_${who}_DATE`, '2001-01-01T00:00:00Z']])) };
const SHA = /^[0-9a-f]{40}$/;
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;

export function git(cwd, args, { env = {}, timeout = 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout, maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...env } },
    (error, stdout, stderr) => error ? reject(Object.assign(error, { stderr, brief: String(stderr || error.message).trim().slice(-300) })) : resolve(stdout.trim()));
  });
}
const quiet = (cwd, args, opts) => git(cwd, args, opts).catch(() => '');

// Folder names on the host: readable, unique per path, letters, digits and dashes only.
export function nameFor(dir) {
  const slug = path.basename(dir).replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '') || 'x';
  return `${slug}-${createHash('sha256').update(path.resolve(dir)).digest('hex').slice(0, 10)}`;
}

export async function snapshot(cwd) {
  const index = path.join(os.tmpdir(), `orbit-index-${randomBytes(8).toString('hex')}`);
  const env = { GIT_INDEX_FILE: index };
  try {
    const current = path.resolve(cwd, await git(cwd, ['rev-parse', '--git-path', 'index']));
    try {
      const { atime, mtime } = fs.statSync(current); // git trusts the index by its time: keep it
      fs.copyFileSync(current, index); fs.utimesSync(index, atime, mtime);
    } catch { fs.rmSync(index, { force: true }); }
    const untracked = (await git(cwd, ['ls-files', '-o', '--exclude-standard', '-z'])).split('\0').filter(Boolean);
    const secrets = untracked.filter(secretLookingFile);
    await git(cwd, ['add', '-A', '--', '.', ...secrets.map(file => `:(exclude,literal,top)${file}`)], { env, timeout: 120_000 });
    const tree = await git(cwd, ['write-tree'], { env });
    const head = await git(cwd, ['rev-parse', '--verify', 'HEAD']);
    return await git(cwd, ['commit-tree', tree, '-p', head, '-m', SNAPSHOT.message], { env: SNAPSHOT.env });
  } finally { fs.rmSync(index, { force: true }); fs.rmSync(`${index}.lock`, { force: true }); }
}
export const currentBranch = cwd => quiet(cwd, ['symbolic-ref', '-q', '--short', 'HEAD']);

// Worktrees whose state does not fit into one snapshot commit stay on the master.
export async function blocker(cwd) {
  const branch = await currentBranch(cwd);
  if (!branch || !BRANCH.test(branch)) return 'detached HEAD';
  if (!await quiet(cwd, ['rev-parse', '--verify', 'HEAD'])) return 'no commits';
  const gitDir = path.resolve(cwd, await git(cwd, ['rev-parse', '--git-dir']));
  if (['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply'].some(f => fs.existsSync(path.join(gitDir, f)))) return 'unfinished merge or rebase';
  if (fs.existsSync(path.join(cwd, '.gitmodules'))) return 'submodules';
  if (await quiet(cwd, ['grep', '-l', 'filter=lfs', '--', '.gitattributes', '**/.gitattributes'])) return 'git lfs';
  return null;
}

const refs = key => ({ sync: `refs/orbit/sync/${key}`, out: `refs/orbit/out/${key}`, heads: `refs/orbit/heads/${key}/` });
// Bases the task names travel under a name of their own session, never as branches.
const baseSpecs = (key, bases) => bases.map(({ name, sha }) => {
  if (!SHA.test(sha) || !BRANCH.test(name)) throw new Error('unexpected base');
  return `+${sha}:refs/orbit/named/${key}/${name}`;
});
const push = ({ cwd, url, env, pack }, specs) =>
  git(cwd, ['push', '-q', '--no-verify', ...(pack ? [`--receive-pack=${pack}`] : []), url, ...specs], { env, timeout: 10 * 60_000 });
export const sendBases = ({ key, bases, ...to }) => push(to, baseSpecs(key, bases));
export const hasCommit = async (cwd, sha) => Boolean(await quiet(cwd, ['rev-parse', '--verify', '-q', `${sha}^{commit}`]));

export async function send({ cwd, key, url, env, snap, pack, bases = [] }) {
  await git(cwd, ['update-ref', refs(key).sync, snap]); // keeps the sent state from being garbage-collected
  const main = (await quiet(cwd, ['symbolic-ref', '-q', 'refs/remotes/origin/HEAD'])) ||
    (await quiet(cwd, ['for-each-ref', '--count=1', '--format=%(refname)', 'refs/remotes/origin/main', 'refs/remotes/origin/master']));
  await push({ cwd, url, env, pack }, [`+${snap}:refs/orbit/in/${key}`, ...(main ? [`+${main}:${main}`] : []), ...baseSpecs(key, bases)]);
}

// Brings the state `snap` (on `branch`) from the host into the worktree. `sent` is what the host started from.
// Returns { changed, conflict, skipped }: conflict is the branch that keeps a result which could not be applied.
export async function receive({ cwd, key, url, env, sent, sentBranch, snap, branch, pack }) {
  if (!SHA.test(snap) || (branch && !BRANCH.test(branch))) throw new Error('unexpected answer of the host');
  const ref = refs(key);
  for (const old of (await quiet(cwd, ['for-each-ref', '--format=%(refname)', ref.heads])).split('\n').filter(Boolean)) await git(cwd, ['update-ref', '-d', old]);
  await git(cwd, ['-c', 'transfer.fsckObjects=true', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', 'fetch', '-q', '--no-tags', '--no-write-fetch-head', ...(pack ? [`--upload-pack=${pack}`] : []), url,
    `+refs/orbit/out/state:${ref.out}`, `+refs/heads/*:${ref.heads}*`], { env, timeout: 10 * 60_000 });
  if (await git(cwd, ['rev-parse', ref.out]) !== snap) throw new Error('the host state changed during the transfer');
  const head = await git(cwd, ['rev-parse', `${snap}^`]);

  // Branches created by the agent. An existing local branch only ever moves forward, and only if nobody has it open.
  const open = new Set((await git(cwd, ['worktree', 'list', '--porcelain'])).split('\n').filter(l => l.startsWith('branch ')).map(l => l.slice('branch refs/heads/'.length)));
  const skipped = [];
  const listed = (await quiet(cwd, ['for-each-ref', '--format=%(objectname) %(refname)', ref.heads])).split('\n').filter(Boolean);
  const heads = new Map(listed.map(l => [l.slice(l.indexOf(' ') + 1 + ref.heads.length), l.slice(0, l.indexOf(' '))]));
  for (const [name, commit] of heads) {
    if (name === sentBranch) continue;
    const local = await quiet(cwd, ['rev-parse', '--verify', '-q', `refs/heads/${name}`]);
    if (local === commit) continue;
    const forward = !local || (!open.has(name) && await git(cwd, ['merge-base', '--is-ancestor', local, commit]).then(() => true, () => false));
    if (forward && BRANCH.test(name)) await git(cwd, ['update-ref', `refs/heads/${name}`, commit, local || '0'.repeat(40)]);
    else skipped.push(name);
  }
  const done = async result => { await git(cwd, ['update-ref', ref.sync, snap]); return { changed: true, conflict: null, skipped, ...result }; };
  if (snap === sent && branch === sentBranch) return done({ changed: false });

  const keep = async () => { // never overwrite what appeared here meanwhile
    const name = `orbit/remote-${key.slice(0, 40)}-${snap.slice(0, 7)}`;
    await git(cwd, ['update-ref', `refs/heads/${name}`, snap]);
    return done({ conflict: name });
  };
  const here = await snapshot(cwd);
  if (here === snap && await currentBranch(cwd) === branch) return done({ changed: false }); // already the same
  if (here !== sent || await currentBranch(cwd) !== sentBranch) return keep();
  if (branch !== sentBranch && branch && (skipped.includes(branch) || open.has(branch))) return keep();

  const oldHead = await git(cwd, ['rev-parse', 'HEAD']);
  try {
    // Two-tree update: only files that differ are written, a local file git does not know about stops it.
    await git(cwd, ['read-tree', here]);
    await quiet(cwd, ['update-index', '-q', '--refresh']);
    await git(cwd, ['read-tree', '-m', '-u', here, snap], { timeout: 120_000 });
  } catch { await quiet(cwd, ['reset', '-q']); return keep(); }
  const sentTip = heads.get(sentBranch);
  if (branch === sentBranch) await git(cwd, ['update-ref', `refs/heads/${sentBranch}`, head, oldHead]);
  else {
    if (branch) await git(cwd, ['symbolic-ref', 'HEAD', `refs/heads/${branch}`]);
    else await git(cwd, ['update-ref', '--no-deref', 'HEAD', head]);
    if (sentTip) await git(cwd, ['update-ref', `refs/heads/${sentBranch}`, sentTip, oldHead]);
  }
  await git(cwd, ['reset', '-q']);
  return done();
}

export async function forget(repo, key) {
  const ref = refs(key);
  const all = (await quiet(repo, ['for-each-ref', '--format=%(refname)', ref.sync, ref.out, ref.heads])).split('\n').filter(Boolean);
  for (const name of all) await quiet(repo, ['update-ref', '-d', name]);
}
