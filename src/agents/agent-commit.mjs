// A local commit for an agent that cannot write git's own folder. The Codex sandbox (workspace-write) opens the working folder
// only: `.git` is read-only there, and in a linked worktree the real git folder lies outside it. Opening that folder would let
// the sandbox plant hooks or config that run later with the bot's rights, so the bot makes the commit itself, outside it.
//
// The agent gives a message and a list of files, nothing else. Where the commit goes is fixed when the task starts: its own
// linked worktree and the branch checked out there. Only plumbing commands are used, so no hook, filter, signing program or
// editor runs, nothing is fetched or pushed, and the branch can only move one commit forward.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { secretLookingFile } from '../bot/agent-artifacts.mjs';
import { secretShapes } from '../redact.mjs';

export const MAX_FILES = 1000;
const MAX_MESSAGE = 5000;
const MAX_FILE = 95 * 1024 * 1024; // GitHub refuses 100 MB: such a commit could never be published
const TEMPLATE = /\.(example|sample|template|dist)$/i;
const MAIN = /^(main|master|trunk)$/i;
const UNFINISHED = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG', 'rebase-merge', 'rebase-apply'];
const no = message => { throw new Error(message); };
const lstat = file => fs.lstatSync(file, { throwIfNoEntry: false });
const text = file => fs.readFileSync(file, 'utf8').trim();

// No system or owner config, no prompt, no network: a partial clone must not reach for its remote either.
const gitEnv = index => ({
  PATH: process.env.PATH, HOME: process.env.HOME, LANG: 'C.UTF-8', GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1', GIT_ALLOW_PROTOCOL: 'none',
  ...(index ? { GIT_INDEX_FILE: index } : {}),
});
function run(args, { env, input, ok = [0], timeout = 120_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, { cwd: '/', env, stdio: ['pipe', 'pipe', 'pipe'], timeout });
    const out = [];
    let err = '';
    child.stdout.on('data', chunk => out.push(chunk));
    child.stderr.on('data', chunk => { err = (err + chunk).slice(-2000); });
    child.on('error', reject);
    child.stdin.on('error', () => {}); // git may leave before it has read everything; its exit code tells the rest
    child.on('close', code => (ok.includes(code) ? resolve(Buffer.concat(out)) : reject(new Error(`git: ${err.trim().split('\n').slice(-3).join(' ') || `exit code ${code}`}`))));
    child.stdin.end(input ?? '');
  });
}

/** The repository and git folder of this very worktree, read from the main copy: the `.git` file in the worktree is only compared. */
function locate(base, cwd) {
  const shared = 'This is the shared project folder, not a working copy of your own: commits are not made here.';
  if (fs.realpathSync(cwd) !== cwd) no('The working folder moved.');
  const main = fs.realpathSync(base), common = path.join(main, '.git');
  if (main === cwd) no(shared);
  if (!lstat(common)?.isDirectory()) no('The project is not an ordinary git repository.');
  const link = path.join(cwd, '.git');
  if (!lstat(link)?.isFile()) no('The working folder is not a worktree of this project.');
  const named = /^gitdir: (.+)$/.exec(text(link))?.[1];
  const dir = named && path.resolve(cwd, named);
  if (!dir || path.dirname(dir) !== path.join(common, 'worktrees') || !lstat(dir)?.isDirectory() || fs.realpathSync(dir) !== dir ||
      path.resolve(dir, text(path.join(dir, 'gitdir'))) !== link) no('The working folder is not a worktree of this project.');
  return { common, dir };
}
function branchOf(dir) {
  const head = path.join(dir, 'HEAD');
  return (lstat(head)?.isFile() && /^ref: refs\/heads\/(.+)$/.exec(text(head))?.[1]) || null;
}

/** The branch a task may commit to, or null: a worktree of its own on a branch that is not the main one. Looked up once, at the start. */
export function commitTarget(base, cwd) {
  try {
    const { dir } = locate(base, cwd);
    const branch = branchOf(dir);
    return branch && !MAIN.test(branch) ? { base, cwd, branch } : null;
  } catch { return null; }
}

function relative(cwd, file) {
  if (typeof file !== 'string' || !file.trim() || file.length > 1000 || /[\x00-\x1f]/.test(file)) no('Each file must be a path inside the working folder.');
  const rel = path.relative(cwd, path.resolve(cwd, file));
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) no(`Outside the working folder: ${file}`);
  if (rel.split(path.sep).some(part => part.toLowerCase() === '.git')) no(`Git's own files cannot be committed: ${file}`);
  return rel;
}

// Whether the path names a regular file of this very copy; false when it is gone (a deletion).
function present(cwd, rel) {
  const parts = rel.split(path.sep);
  for (let i = 1; i < parts.length; i++) {
    const dir = path.join(cwd, ...parts.slice(0, i)), stat = lstat(dir);
    if (!stat || stat.isFile()) return false;
    if (!stat.isDirectory()) no(`The path goes through a symbolic link: ${rel}`);
    if (lstat(path.join(dir, '.git'))) no(`This file belongs to another repository: ${rel}`);
  }
  const stat = lstat(path.join(cwd, rel));
  if (!stat) return false;
  if (stat.isSymbolicLink()) no(`Symbolic links are not committed: ${rel}`);
  if (stat.isDirectory()) no(`List files, not folders: ${rel}`);
  if (!stat.isFile()) no(`Not a regular file: ${rel}`);
  return true;
}
// The content itself, read once: what is checked is what is committed.
function readFile(cwd, rel) {
  if (!present(cwd, rel)) return null;
  const full = path.join(cwd, rel);
  const fd = fs.openSync(full, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    // A folder on the way could have been replaced by a link after the check above.
    const opened = process.platform === 'linux' ? fs.readlinkSync(`/proc/self/fd/${fd}`) : fs.realpathSync(full);
    const now = fs.fstatSync(fd);
    if (opened !== full || !now.isFile()) no(`The file changed while it was read: ${rel}`);
    if (now.size > MAX_FILE) no(`Larger than ${MAX_FILE / 1024 / 1024} MB: ${rel}`);
    return { bytes: fs.readFileSync(fd), mode: now.mode & 0o111 ? '100755' : '100644' };
  } finally { fs.closeSync(fd); }
}

/**
 * One commit on the task's own branch. `target` comes from commitTarget(), never from the request.
 * `hasSecret(text)`: the installation's own secrets by value. `active()`: the task still runs.
 */
export async function commitWork(target, request, { hasSecret = () => false, active = () => true } = {}) {
  if (!target) no('Commits are available only to a task in a working copy and branch of its own. In the shared project folder leave the files as they are and say so in the report.');
  const { files, message, ...extra } = request || {};
  if (Object.keys(extra).length) no('Only message and files are accepted.');
  if (typeof message !== 'string' || !message.trim() || message.length > MAX_MESSAGE || message.includes('\0')) no(`A commit message of 1 to ${MAX_MESSAGE} characters is required.`);
  if (!Array.isArray(files) || !files.length || files.length > MAX_FILES) no(`List 1 to ${MAX_FILES} files.`);
  const { base, cwd, branch } = target;
  const { common, dir } = locate(base, cwd);
  if (branchOf(dir) !== branch) no(`The branch of this task is ${branch}; another one is checked out.`);
  if (MAIN.test(branch)) no('Commits to the main branch are not allowed.');
  if (UNFINISHED.some(name => lstat(path.join(dir, name)))) no('A merge or rebase is unfinished here.');
  const rels = [...new Set(files.map(file => relative(cwd, file)))];
  for (const rel of rels) present(cwd, rel);

  const plain = [`--git-dir=${dir}`, `--work-tree=${cwd}`, '-c', 'core.bare=false', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null',
    '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-c', 'core.protectHFS=true', '-c', 'core.protectNTFS=true'];
  // Programs named in the repository's config: content filters and (in newer git) hooks.
  const keys = (await run([...plain, 'config', '-z', '--name-only', '--get-regexp', '^(filter|hook)\\.'], { env: gitEnv(), ok: [0, 1] })).toString().split('\0').filter(Boolean);
  const off = [...new Set(keys.map(key => key.slice(0, key.lastIndexOf('.'))))].flatMap(name => name.startsWith('hook.') ? [`${name}.enabled=false`]
    : ['clean=', 'smudge=', 'process=', 'required=false'].map(value => `${name}.${value}`)).flatMap(value => ['-c', value]);
  const git = (args, { index, ...options } = {}) => run([...plain, ...off, ...args], { ...options, env: gitEnv(index) });
  const line = async (args, options) => (await git(args, options)).toString().trim();

  const main = await line(['symbolic-ref', '-q', 'refs/remotes/origin/HEAD'], { ok: [0, 1] });
  if (main === `refs/remotes/origin/${branch}`) no('Commits to the main branch are not allowed.');
  const head = await line(['rev-parse', '--verify', 'HEAD^{commit}']);
  const listed = Buffer.from(rels.map(rel => `${rel}\0`).join(''));
  // "./" keeps a name that starts with ":" from being read as a pattern.
  const ignored = (await git(['check-ignore', '-z', '--stdin'], { input: rels.map(rel => `./${rel}\0`).join(''), ok: [0, 1] })).toString().split('\0').filter(Boolean);
  if (ignored.length) no(`Ignored by .gitignore: ${ignored.slice(0, 5).join(', ')}`);
  // Git LFS, git-crypt: without their program the raw content would land in history.
  const attrs = (await git(['check-attr', '-z', '--stdin', 'filter'], { input: listed })).toString().split('\0');
  for (let i = 0; i + 2 < attrs.length; i += 3) if (!['unspecified', 'unset', 'set', ''].includes(attrs[i + 2])) no(`The file goes through the git filter "${attrs[i + 2]}", which is not run here: ${attrs[i]}`);

  const secretIn = value => hasSecret(value) || secretShapes(value).length > 0;
  if (secretIn(message)) no('The commit message looks like it contains a secret.');
  const entries = [];
  for (const rel of rels) {
    const file = readFile(cwd, rel);
    if (!file) {
      const known = (await git(['ls-files', '-z', '-t', '--', `:(literal)${rel}`])).toString().split('\0').filter(Boolean);
      if (!known.some(row => row.slice(2) === rel)) no(`No such file: ${rel}`);
      if (known.some(row => row.startsWith('S '))) no(`Left out of this working copy on purpose, not deleted: ${rel}`);
      entries.unshift(`0 ${'0'.repeat(head.length)}\t${rel}\0`); // deletions first: a file may take the place of a folder
      continue;
    }
    if (secretLookingFile(rel) && !TEMPLATE.test(rel)) no(`Looks like a file with secrets: ${rel}`);
    const content = file.bytes.toString('latin1');
    if (hasSecret(content)) no(`The file contains a secret of this server: ${rel}`);
    const shapes = file.bytes.subarray(0, 8000).includes(0) ? [] : secretShapes(content); // binary data matches by chance only
    if (shapes.length) { // what the last commit already has (a fake token of a test) is not new
      const before = (await git(['cat-file', 'blob', `HEAD:${rel}`], { ok: [0, 128] })).toString('latin1');
      if (shapes.some(shape => !before.includes(shape))) no(`The file looks like it contains a token or a private key: ${rel}`);
    }
    const id = await line(['hash-object', '-w', '--stdin', `--path=${rel}`], { input: file.bytes });
    entries.push(`${file.mode} ${id}\t${rel}\0`);
  }

  // Work files lie in git's own folder, which the sandbox cannot touch. index.lock keeps every other git command out meanwhile.
  const index = path.join(dir, 'index'), lock = `${index}.lock`, tag = randomBytes(6).toString('hex');
  const forTree = path.join(dir, `orbit-tree-${tag}`), forCopy = path.join(dir, `orbit-index-${tag}`);
  try { fs.copyFileSync(index, lock, fs.constants.COPYFILE_EXCL); }
  catch (error) { no(error.code === 'EEXIST' ? 'Another git command is working in this copy. Try again in a minute.' : 'The working copy has no git index.'); }
  let held = true;
  try {
    const put = at => git(['update-index', '-z', '--index-info'], { index: at, input: entries.join('') });
    // Only the listed files go in, also when somebody had staged others.
    await git(['read-tree', head], { index: forTree });
    await put(forTree);
    const tree = await line(['write-tree'], { index: forTree });
    if (tree === await line(['rev-parse', `${head}^{tree}`])) no('Nothing to commit: these files are the same as in the last commit.');
    fs.copyFileSync(lock, forCopy);
    await put(forCopy);
    const who = await identity(common);
    const commit = (await run([...plain, ...off, 'commit-tree', tree, '-p', head], { input: `${message.trim()}\n`, env: { ...gitEnv(), ...who } })).toString().trim();
    if (!active()) no('The task has ended.');
    if (branchOf(dir) !== branch) no('The branch changed during the commit.');
    const subject = message.trim().split('\n')[0].slice(0, 100);
    await run([...plain, ...off, 'update-ref', '-m', `commit: ${subject}`, `refs/heads/${branch}`, commit, head], { env: { ...gitEnv(), ...who } });
    fs.renameSync(forCopy, lock);
    fs.renameSync(lock, index);
    held = false; // from here the lock belongs to whoever takes it next
    const skipped = ['pre-commit', 'commit-msg'].filter(name => lstat(path.join(common, 'hooks', name)));
    return { commit, branch, files: entries.length, subject, ...(skipped.length ? { hooksNotRun: skipped } : {}) };
  } finally {
    for (const file of [forTree, forCopy, `${forTree}.lock`, `${forCopy}.lock`, ...(held ? [lock] : [])]) fs.rmSync(file, { force: true });
  }
}

// The author is the one an ordinary commit in this project would have: names only, read with the owner's config.
async function identity(common) {
  const env = { PATH: process.env.PATH, HOME: process.env.HOME };
  const read = async key => (await run([`--git-dir=${common}`, 'config', key], { env, ok: [0, 1] })).toString().trim();
  const name = await read('user.name') || 'ORBIT', email = await read('user.email') || 'orbit@localhost';
  return Object.fromEntries(['AUTHOR', 'COMMITTER'].flatMap(who => [[`GIT_${who}_NAME`, name], [`GIT_${who}_EMAIL`, email]]));
}
