import { execFile } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';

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

async function checkFile(cwd, path) {
  if (!localPath(path) || !cwd) return false;
  try {
    const root = await realpath(cwd);
    const resolved = await realpath(resolve(root, path));
    const rel = relative(root, resolved);
    return Boolean(rel && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel) && !rel.split(sep).includes('.git') && (await stat(resolved)).isFile());
  } catch { return false; }
}

export const stripEvidence = answer => String(answer || '').replace(marker, '').trim();
export const evidenceInstruction = 'In your final reply, add one line ORBIT_EVIDENCE {"files":["project-relative/path"],"commit":"full HEAD object id","sent":["basename"]}. Include only applicable claims; omit empty fields. For a local branch to review, commit to the assigned worktree branch, leave it clean and supply the full HEAD ID. Use ORBIT_EVIDENCE {} if this is analysis with no artifact. A claim is not proof.';

// No model, network, or content reads. Queue/CLI success, file existence and receipt are distinct.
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

async function inspect({ answer, cwd, baseline, receipts }) {
  const lines = [...String(answer || '').matchAll(marker)];
  if (!lines.length) return { status: 'unverified', issues: ['No structured evidence provided.'] };
  let claim;
  try { if (lines.length === 1 && lines[0][1].length <= 4000) claim = JSON.parse(lines[0][1]); } catch {}
  const bounded = value => Array.isArray(value) && value.length <= 8 && value.every(x => typeof x === 'string' && x.length <= 240);
  if (!claim || typeof claim !== 'object' || Array.isArray(claim) || Object.keys(claim).some(k => !['files', 'commit', 'sent'].includes(k)) ||
      (Object.hasOwn(claim, 'files') && !bounded(claim.files)) || (Object.hasOwn(claim, 'sent') && !bounded(claim.sent)) ||
      (Object.hasOwn(claim, 'commit') && (typeof claim.commit !== 'string' || !oid.test(claim.commit)))) {
    return { status: 'mismatch', issues: ['Invalid evidence manifest.'] };
  }
  const issues = [];
  const present = await Promise.all((claim.files || []).map(path => checkFile(cwd, path)));
  const filesPresent = present.filter(Boolean).length;
  if (filesPresent !== present.length) issues.push('Claimed files are missing or outside the task workspace.');
  const sent = claim.sent || [];
  const filesAccepted = sent.filter(name => receipts.some(x => x.name === name && Number.isSafeInteger(x.messageId) && x.messageId > 0)).length;
  if (sent.length !== filesAccepted) issues.push('Missing Telegram API receipts for claimed file deliveries.');
  let branch = null;
  const head = claim.commit ? await readHead(cwd) : null;
  if (claim.commit && claim.commit !== head) issues.push('Claimed commit does not match local HEAD.');
  if (claim.commit && claim.commit === head && baseline) {
    branch = await readyBranch(cwd, baseline, head);
    if (!branch) issues.push('Branch is unchanged, detached, dirty or not descended from its starting commit.');
  }
  const hasEvidence = Boolean(claim.commit || present.length || sent.length);
  return { status: issues.length ? 'mismatch' : hasEvidence ? 'verified' : 'no_artifacts', issues, filesPresent, filesAccepted,
    ...(claim.commit && claim.commit === head ? { commit: head } : {}), ...(branch ? { branch } : {}) };
}

export function criticNote(result) {
  return `Evidence check: ${result.status}. ${result.issues.join(' ')}${result.filesPresent ? ` Files present: ${result.filesPresent}.` : ''}${result.filesAccepted ? ` Telegram file receipts: ${result.filesAccepted}.` : ''}${result.commit ? ` Local HEAD: ${result.commit}.` : ''} No remote action or owner read receipt verified.`;
}
