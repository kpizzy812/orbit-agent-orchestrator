import { execFile } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { isPicture } from './shift-pictures.mjs';

const exec = promisify(execFile);
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const marker = /^ORBIT_EVIDENCE[ \t]+([^\n]*)$/gm;
const localPath = value => typeof value === 'string' && value.length > 0 && value.length <= 240 &&
  !isAbsolute(value) && !/[\\\p{Cc}\p{Cf}]/u.test(value) && !value.split('/').some(x => ['..', '.git'].includes(x));
const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
async function git(cwd, ...args) {
  const { stdout } = await exec('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...args], {
    cwd, env: { ...gitEnv, GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }, timeout: 2500, maxBuffer: 128 * 1024,
  });
  return stdout.trim();
}

export async function readHead(cwd) {
  if (!cwd) return null;
  try {
    const result = await git(cwd, 'rev-parse', '--verify', 'HEAD');
    return oid.test(result) ? result : null;
  } catch { return null; }
}

async function status(cwd) {
  // `git status` can invoke configured clean filters. The critic must never run them.
  let names = '';
  try { names = await git(cwd, 'config', '--name-only', '--get-regexp', '^filter\\..*\\.(clean|process|required)$'); }
  catch (error) { if (error.code !== 1) throw error; }
  const overrides = [...new Set(names.split('\n').filter(Boolean))].flatMap(key => ['-c', `${key}=${key.endsWith('.required') ? 'false' : ''}`]);
  return git(cwd, ...overrides, 'status', '--porcelain', '--untracked-files=normal', '--ignore-submodules=dirty');
}
export async function cleanBranch(cwd) {
  try {
    const [ref, head, changes] = await Promise.all([git(cwd, 'symbolic-ref', '--quiet', 'HEAD'), readHead(cwd), status(cwd)]);
    return ref.startsWith('refs/heads/') && head && !changes ? { branch: ref.slice('refs/heads/'.length), head } : null;
  } catch { return null; }
}

export async function readyBranch(cwd, baseline, commit) {
  if (!cwd || !oid.test(baseline) || !oid.test(commit) || baseline === commit) return null;
  try {
    const [snapshot] = await Promise.all([cleanBranch(cwd), git(cwd, 'merge-base', '--is-ancestor', baseline, commit)]);
    return snapshot?.head === commit ? snapshot.branch : null;
  } catch { return null; }
}

// The same question for a working copy that was released to save disk space: the branch still stands for it.
export async function releasedBranch(repo, branch, baseline, commit) {
  if (!repo || !branch || !oid.test(baseline) || !oid.test(commit) || baseline === commit) return null;
  try {
    const [tip] = await Promise.all([git(repo, 'rev-parse', '--verify', `refs/heads/${branch}^{commit}`), git(repo, 'merge-base', '--is-ancestor', baseline, commit)]);
    return String(tip).trim() === commit ? branch : null;
  } catch { return null; }
}

// A path inside root (after symlinks), never .git, and a regular file.
async function fileIn(root, path) {
  try {
    const base = await realpath(root);
    const resolved = await realpath(resolve(base, path));
    const rel = relative(base, resolved);
    return Boolean(rel && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel) && !rel.split(sep).includes('.git') && (await stat(resolved)).isFile());
  } catch { return false; }
}
async function checkFile(cwd, path) {
  if (!localPath(path) || !cwd) return false;
  return fileIn(cwd, path);
}
async function topLevel(cwd) {
  try { return await git(cwd, 'rev-parse', '--show-toplevel'); } catch { return null; }
}
// The claimed path exists in the claimed commit's tree or was touched (also deleted) by it. Object reads only.
async function inCommit(cwd, commit, path, touched) {
  if (!commit || !localPath(path)) return false;
  if (touched.has(path)) return true;
  try { await git(cwd, 'cat-file', '-e', `${commit}:${path}`); return true; } catch { return false; }
}
async function resolveCommit(cwd, claimed) {
  try {
    const full = await git(cwd, 'rev-parse', '--verify', '--quiet', '--end-of-options', `${claimed}^{commit}`);
    return oid.test(full) && full.startsWith(claimed) ? full : null;
  } catch { return null; }
}
async function branchesAt(cwd, commit) {
  try { return (await git(cwd, 'for-each-ref', '--points-at', commit, '--format=%(refname:short)', 'refs/heads')).split('\n').filter(Boolean).slice(0, 3); }
  catch { return []; }
}
async function ancestorOfHead(cwd, commit) {
  try { await git(cwd, 'merge-base', '--is-ancestor', commit, 'HEAD'); return true; } catch { return false; }
}
async function touchedBy(cwd, commit) {
  try { return new Set((await git(cwd, 'diff-tree', '--no-commit-id', '--name-only', '-r', '--root', commit)).split('\n').filter(Boolean)); }
  catch { return new Set(); }
}

export const stripEvidence = answer => String(answer || '').replace(marker, '').replace(/^ORBIT_SHOW[ \t]+\{.*$/gm, '').trim();
export const evidenceInstruction = 'In your final reply, add one line ORBIT_EVIDENCE {"files":["project-relative/path"],"commit":"full HEAD object id","sent":["basename"]}. Include only applicable claims; omit empty fields. List up to 20 key files. For commit give the full 40-character id from git rev-parse HEAD. For a local branch to review, commit to the assigned worktree branch, leave it clean and supply the full HEAD ID. Use ORBIT_EVIDENCE {} if this is analysis with no artifact. A claim is not proof.';

// No model, network, or content reads. Queue/CLI success, file existence and receipt are distinct.
// issues: claims that are false (status mismatch). notes: harmless formatting or location slips (status noted).
// With a baseline (backlog run) the result must be the assigned worktree's HEAD: a commit elsewhere is an issue.
export async function critique({ answer, cwd, baseline, receipts = [] }) {
  const evidence = await inspect({ answer, cwd, baseline, receipts });
  if (baseline && !evidence.branch) {
    const snapshot = await cleanBranch(cwd);
    if (snapshot?.head !== baseline) {
      evidence.workspaceChanged = true;
      evidence.status = 'mismatch';
      evidence.issues.push('Workspace differs from the launch snapshot without a verified branch.');
    }
  }
  return evidence;
}

const FILE_LIMIT = 20;
const baseName = name => String(name).normalize('NFC').split(/[\\/]/u).pop().toLowerCase();

async function inspect({ answer, cwd, baseline, receipts }) {
  const lines = [...String(answer || '').matchAll(marker)];
  if (!lines.length) return { status: 'unverified', issues: ['No structured evidence provided.'], notes: [] };
  const notes = [];
  // A report may quote the instruction or an earlier draft line: the last line is the claim.
  if (lines.length > 1) notes.push('Several evidence lines; the last one was checked.');
  let claim;
  const raw = lines.at(-1)[1].trim().replace(/^`+|`+$/gu, '');
  try { if (raw.length <= 8000) claim = JSON.parse(raw); } catch {}
  const list = value => Array.isArray(value) && value.length <= 200 && value.every(x => typeof x === 'string' && x.length <= 240);
  if (!claim || typeof claim !== 'object' || Array.isArray(claim) ||
      (Object.hasOwn(claim, 'files') && !list(claim.files)) || (Object.hasOwn(claim, 'sent') && !list(claim.sent)) ||
      (Object.hasOwn(claim, 'commit') && (typeof claim.commit !== 'string' || !/^[a-f0-9]{7,64}$/u.test(claim.commit.toLowerCase())))) {
    return { status: 'mismatch', issues: ['Invalid evidence manifest.'], notes };
  }
  const extra = Object.keys(claim).filter(k => !['files', 'commit', 'sent'].includes(k));
  if (extra.length) notes.push('Unknown evidence fields were ignored.');
  const issues = [];
  let branch = null, resolved = null, elsewhere = null;
  const head = claim.commit ? await readHead(cwd) : null;
  if (claim.commit) {
    const wanted = claim.commit.toLowerCase();
    resolved = head && head.startsWith(wanted) ? head : await resolveCommit(cwd, wanted);
    if (resolved && !oid.test(wanted)) notes.push('Abbreviated commit id.');
    if (!resolved) issues.push('Claimed commit does not exist in the repository.');
    else if (resolved !== head) {
      const tips = await branchesAt(cwd, resolved);
      if (baseline) issues.push('Claimed commit does not match local HEAD.');
      else if (tips.length) { elsewhere = tips[0]; notes.push(`Commit is the tip of branch ${tips[0]}, not of the session folder.`); }
      else if (await ancestorOfHead(cwd, resolved)) notes.push('Commit is an earlier commit of the session branch, not its HEAD.');
      else issues.push('Claimed commit is neither local HEAD, a branch tip nor in the session history.');
    }
  }
  const files = claim.files || [];
  const checked = files.slice(0, FILE_LIMIT);
  if (files.length > FILE_LIMIT) notes.push(`${files.length - FILE_LIMIT} more files were not checked.`);
  const top = checked.length ? await topLevel(cwd) : null;
  const touched = resolved && checked.length ? await touchedBy(cwd, resolved) : new Set();
  const present = await Promise.all(checked.map(async path => {
    if (await checkFile(cwd, path)) return 'here';
    if (!localPath(path)) return null;
    if (top && top !== cwd && await fileIn(top, path)) return 'root';
    return await inCommit(cwd, resolved, path, touched) ? 'commit' : null;
  }));
  const filesPresent = present.filter(Boolean).length;
  const pictures = checked.filter((path, i) => present[i] === 'here' && isPicture(path)); // for the summary of a night shift
  if (checked.length && !filesPresent) issues.push('Claimed files are missing or outside the task workspace.');
  else if (filesPresent !== checked.length) notes.push(`${checked.length - filesPresent} claimed files were not found.`);
  if (present.some(x => x === 'root' || x === 'commit')) notes.push('Some files were found at the repository root or in the commit, not in the session folder.');
  const sent = claim.sent || [];
  const accepted = receipts.filter(x => Number.isSafeInteger(x?.messageId) && x.messageId > 0).map(x => baseName(x.name));
  const filesAccepted = sent.filter(name => accepted.includes(baseName(name))).length;
  if (sent.length !== filesAccepted) issues.push('Missing Telegram API receipts for claimed file deliveries.');
  if (claim.commit && resolved && resolved === head && baseline) {
    branch = await readyBranch(cwd, baseline, head);
    if (!branch) issues.push('Branch is unchanged, detached, dirty or not descended from its starting commit.');
  }
  const hasEvidence = Boolean(claim.commit || checked.length || sent.length);
  const status = issues.length ? 'mismatch' : !hasEvidence ? 'no_artifacts' : notes.length ? 'noted' : 'verified';
  return { status, issues, notes, filesPresent, filesAccepted,
    ...(resolved && resolved === head ? { commit: head } : {}), ...(elsewhere ? { elsewhere, claimedCommit: resolved } : {}), ...(branch ? { branch } : {}), ...(pictures.length ? { pictures } : {}) };
}

export function criticNote(result) {
  const notes = result.notes?.length ? ` Notes: ${result.notes.join(' ')}` : '';
  return `Evidence check: ${result.status}. ${result.issues.join(' ')}${notes}${result.filesPresent ? ` Files present: ${result.filesPresent}.` : ''}${result.filesAccepted ? ` Telegram file receipts: ${result.filesAccepted}.` : ''}${result.commit ? ` Local HEAD: ${result.commit}.` : ''} No remote action or owner read receipt verified.`;
}
