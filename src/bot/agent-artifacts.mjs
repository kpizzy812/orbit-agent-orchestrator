import fs from 'node:fs';
import path from 'node:path';
import { isLinkedWorktreeDir, registeredWorktree } from '../agents/git-workspaces.mjs';
import { t } from '../i18n.mjs';

const MAX_FILE = 45 * 1024 * 1024;
const within = (root, file) => root && (file === root || file.startsWith(root.endsWith(path.sep) ? root : root + path.sep));
const canonical = (dir) => {
  try { return fs.realpathSync(dir); } catch { return null; }
};

// Snapshot the workspace selected by the bot, never a path supplied in the tool request.
export function artifactScope(projectDir, workdir, { projectsDir, managedDir, dataDir, blockedDirs = [], register = registeredWorktree } = {}) {
  let project = canonical(projectDir);
  if (project && projectsDir) {
    const root = canonical(projectsDir);
    // The operator's projects root may be a symlink; a project's folder may not redirect the route.
    const expected = root && path.resolve(root, path.relative(projectsDir, projectDir));
    if (!within(root, expected) || project !== expected) project = null;
  }
  const cwd = canonical(workdir);
  const workspace = project && cwd && cwd === path.resolve(workdir) && cwd !== project && register(project, cwd) === cwd && isLinkedWorktreeDir(cwd) ? cwd : null;
  return { project, workspace, managed: canonical(managedDir), blocked: [dataDir, ...blockedDirs].map(canonical).filter(Boolean) };
}

export function restrictArtifactScope(scope, blockedDirs) {
  return { ...scope, blocked: [...scope.blocked, ...blockedDirs.map(canonical).filter(Boolean)] };
}

export function secretLookingFile(file) {
  const name = path.basename(file).toLowerCase();
  return /^\.env(\.|$)|\.env$|^\.netrc$|^\.npmrc$|^\.pgpass$|^credentials?(\.|$)|^id_(rsa|dsa|ecdsa|ed25519)$|\.(pem|key|p12|pfx|keystore|kdbx)$/.test(name)
    || /(?:^|\/)\.(?:git|ssh|gnupg|aws|docker|kube)(?:\/|$)/.test(file);
}

function allowedRoot(scope, file) {
  if (secretLookingFile(file) || scope.blocked.some(dir => within(dir, file))) {
    throw new Error('Refusing to send a protected file (.env, keys, credentials, or private data).');
  }
  if (within(scope.workspace, file)) return scope.workspace;
  if (within(scope.managed, file) || !within(scope.project, file)) throw new Error('Files must stay in the task project or its selected worktree.');
  for (let dir = path.dirname(file); dir !== scope.project && within(scope.project, dir); dir = path.dirname(dir)) {
    if (isLinkedWorktreeDir(dir)) throw new Error('This worktree is not selected for the task.');
  }
  return scope.project;
}

// `read` false: only the checks, for a file that is processed by path (a video over the upload limit).
export function readArtifact(scope, file, { limit = MAX_FILE, read = true } = {}) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) throw new Error('Each file path must be absolute.');
  const root = allowedRoot(scope, path.resolve(file));
  const resolved = fs.realpathSync(file);
  if (root !== allowedRoot(scope, resolved)) throw new Error('File links must stay within the same checkout.');
  // Pin the open file before reading. In production (Linux), verify the descriptor path too,
  // in case a parent directory was replaced by a symlink between realpath and open.
  const fd = fs.openSync(resolved, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    if (process.platform === 'linux' && fs.readlinkSync(`/proc/self/fd/${fd}`) !== resolved) throw new Error('File changed while opening it. Try again.');
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size < 1 || stat.size > limit) throw new Error(`Each file must be a non-empty regular file of at most ${Math.round(limit / 1024 / 1024)} MB, with no hard links.`);
    if (!read) return { path: resolved, size: stat.size, sig: `${resolved}|${stat.size}|${Math.round(stat.mtimeMs)}` };
    const bytes = Buffer.alloc(stat.size);
    if (fs.readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length) throw new Error('File changed while reading it. Try again.');
    return { name: path.basename(resolved), bytes };
  } finally { fs.closeSync(fd); }
}

export function isOggOpus(bytes) {
  return bytes.length > 64 && bytes.toString('latin1', 0, 4) === 'OggS' && bytes.subarray(0, 120).includes('OpusHead');
}

export function artifactTracker() {
  return { confirmed: new Set(), unconfirmed: 0, pending: 0 };
}

export async function deliverArtifacts(files, scope, tracker, upload) {
  if (!Array.isArray(files) || files.length < 1 || files.length > 10) {
    tracker.unconfirmed++;
    throw new Error('Send between 1 and 10 files per call.');
  }
  const sent = [], failed = [];
  const fail = (index, status, error, name) => {
    tracker.unconfirmed++;
    failed.push({ index, ...(name ? { name } : {}), status, error });
  };
  for (const [index, item] of files.entries()) {
    let file;
    try { file = readArtifact(scope, item?.path); }
    catch (error) { fail(index, 'rejected', error.code ? 'Could not open the file.' : error.message); continue; }
    const caption = typeof item.caption === 'string' ? item.caption.slice(0, 900) : '';
    const photo = /\.(png|jpe?g|webp)$/i.test(file.name) && file.bytes.length <= 9 * 1024 * 1024;
    // A real Opus-in-Ogg file is a voice message (bubble), not an audio attachment.
    const voice = /\.(?:ogg|oga|opus)$/i.test(file.name) && isOggOpus(file.bytes);
    let data;
    tracker.pending++;
    try { data = await upload({ ...file, caption, photo, voice }); }
    catch { fail(index, 'unconfirmed', 'No Telegram acknowledgement; do not assume the file was delivered.', file.name); continue; }
    finally { tracker.pending--; }
    if (data?.ok === false) { fail(index, 'rejected', 'Telegram rejected the upload.', file.name); continue; }
    const messageId = data?.result?.message_id;
    if (data?.ok !== true || !Number.isSafeInteger(messageId) || messageId <= 0) {
      fail(index, 'unconfirmed', 'Telegram did not return a message ID.', file.name);
      continue;
    }
    sent.push({ index, name: file.name, messageId });
    tracker.confirmed.add(messageId);
  }
  return { status: failed.length === 0 ? 'delivered' : sent.length ? 'partial' : 'failed', sent, failed };
}

export function artifactReceipt(tracker) {
  if (!tracker) return '';
  const count = tracker.confirmed.size;
  const unconfirmed = tracker.unconfirmed + tracker.pending;
  return unconfirmed
    ? t('📎 Telegram file receipts (bot): {count} confirmed, {unconfirmed} unsuccessful or unconfirmed.', { count, unconfirmed })
    : t('📎 Telegram file receipts (bot): {count} confirmed.', { count });
}
