// Session journals of Claude Code (<config dir>/projects/<folder>/<session>.jsonl). A session silent for days is packed into
// <config dir>/journal-archive/<folder>/ and unpacked to the same place right before it continues. The CLI itself drops journals
// after 30 days (cleanupPeriodDays) and does not look into the archive; here they are kept for 90 days of silence.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createHash, randomBytes } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { Writable } from 'node:stream';

const fsp = fs.promises;
const DAY = 24 * 3600e3;
const SESSION = /^[A-Za-z0-9-]{8,64}$/;
const ZSTD = typeof zlib.createZstdCompress === 'function'; // Node 22.15+
const EXT = ['.zst', '.gz'];
const MIN_BYTES = 64 * 1024; // smaller ones do not free a noticeable amount

const packer = () => {
  if (!ZSTD) return zlib.createGzip({ level: 6 });
  const c = zlib.constants;
  return zlib.createZstdCompress({ params: { [c.ZSTD_c_compressionLevel]: 6, [c.ZSTD_c_enableLongDistanceMatching]: 1, [c.ZSTD_c_windowLog]: 27 } });
};
const unpacker = (file) => (file.endsWith('.zst') ? zlib.createZstdDecompress() : zlib.createGunzip());

/** Packed journals of sessions silent longer than `keepMs`: [{ file, id, bytes, newest }]. The archive keeps the session's last activity as its time. */
export async function expiredJournals(configDir, { keepMs, now = Date.now() } = {}) {
  const base = path.join(configDir, 'journal-archive'), rows = [];
  if (!(keepMs > 0)) return rows;
  for (const folder of await fsp.readdir(base).catch(() => [])) for (const name of await fsp.readdir(path.join(base, folder)).catch(() => [])) {
    const id = /^(.+)\.jsonl\.(?:zst|gz)$/.exec(name)?.[1], file = path.join(base, folder, name);
    const st = id && await fsp.lstat(file).catch(() => null);
    if (st?.isFile() && now - st.mtimeMs > keepMs) rows.push({ file, id, bytes: st.blocks * 512, newest: st.mtimeMs });
  }
  return rows;
}

/** Where the packed journal of a session is, or null. */
export function packedJournal(configDir, id, fsApi = fs) {
  if (!configDir || !SESSION.test(String(id || ''))) return null;
  const base = path.join(configDir, 'journal-archive');
  try {
    for (const folder of fsApi.readdirSync(base)) for (const ext of EXT) {
      const file = path.join(base, folder, `${id}.jsonl${ext}`);
      if (fsApi.existsSync(file)) return { file, target: path.join(configDir, 'projects', folder, `${id}.jsonl`) };
    }
  } catch {}
  return null;
}

const restoring = new Map();
/** Puts a packed journal back. True when it was unpacked. The archive goes only after the journal is in place. */
export function restoreJournal(configDir, id) {
  const hit = packedJournal(configDir, id);
  if (!hit) return Promise.resolve(false);
  if (!restoring.has(hit.file)) restoring.set(hit.file, (async () => {
    if (fs.existsSync(hit.target)) return false; // the session went on without its archive: both stay
    await fsp.mkdir(path.dirname(hit.target), { recursive: true, mode: 0o700 });
    const temp = `${hit.target}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      await pipeline(fs.createReadStream(hit.file), unpacker(hit.file), fs.createWriteStream(temp, { mode: 0o600, flush: true }));
      await fsp['link'](temp, hit.target); // fails instead of overwriting a journal that has just appeared
    } finally { await fsp.rm(temp, { force: true }); }
    await fsp.rm(hit.file, { force: true });
    return true;
  })().finally(() => restoring.delete(hit.file)));
  return restoring.get(hit.file);
}

/** Sessions a running process has open: named on a command line, or registered by a live CLI in <config dir>/sessions. */
async function liveSessions(configDir) {
  let text = '';
  for (const pid of (await fsp.readdir('/proc').catch(() => [])).filter((p) => /^\d+$/.test(p))) text += await fsp.readFile(`/proc/${pid}/cmdline`, 'utf8').catch(() => '');
  const ids = new Set();
  for (const name of await fsp.readdir(path.join(configDir, 'sessions')).catch(() => [])) {
    try {
      const { pid, sessionId } = JSON.parse(await fsp.readFile(path.join(configDir, 'sessions', name), 'utf8'));
      if (fs.existsSync(`/proc/${pid}`)) ids.add(sessionId);
    } catch {}
  }
  return (id) => ids.has(id) || text.includes(id);
}

/** Journals of sessions silent for `olderMs`, largest first: [{ file, id, folder, bytes, newest }]. */
export async function oldJournals(configDir, { olderMs = 3 * DAY, now = Date.now() } = {}) {
  const base = path.join(configDir, 'projects'), rows = [], live = await liveSessions(configDir);
  for (const folder of await fsp.readdir(base).catch(() => [])) for (const name of await fsp.readdir(path.join(base, folder)).catch(() => [])) {
    const id = name.replace(/\.jsonl$/, ''), file = path.join(base, folder, name);
    if (id === name || !SESSION.test(id)) continue;
    const st = await fsp.lstat(file).catch(() => null);
    if (!st?.isFile() || st.nlink > 1 || st.size < MIN_BYTES || now - st.mtimeMs < olderMs || live(id)) continue;
    rows.push({ file, id, folder, bytes: st.blocks * 512, newest: st.mtimeMs });
  }
  return rows.sort((a, b) => b.bytes - a.bytes);
}

async function digest(...streams) {
  const hash = createHash('sha256');
  await pipeline(...streams, new Writable({ write(chunk, _e, done) { hash.update(chunk); done(); } }));
  return hash.digest('hex');
}

/** Packs one journal, reads the archive back and compares, then drops the original. Returns the bytes freed, 0 when it stays. */
export async function packJournal(configDir, row) {
  const dir = path.join(configDir, 'journal-archive', row.folder), ext = ZSTD ? '.zst' : '.gz';
  const target = path.join(dir, `${row.id}.jsonl${ext}`), temp = `${target}.${randomBytes(4).toString('hex')}.tmp`;
  if (packedJournal(configDir, row.id)) return 0;
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  await fsp.chmod(path.join(configDir, 'journal-archive'), 0o700);
  try {
    const before = await fsp.stat(row.file);
    await pipeline(fs.createReadStream(row.file), packer(), fs.createWriteStream(temp, { mode: 0o600, flush: true }));
    const same = await digest(fs.createReadStream(temp), unpacker(target)) === await digest(fs.createReadStream(row.file));
    const packed = await fsp.stat(temp), after = await fsp.stat(row.file);
    if (!same || packed.size >= before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs) return 0; // it is in use again
    await fsp.utimes(temp, before.atime, before.mtime);
    await fsp.rename(temp, target);
    const last = await fsp.stat(row.file);
    if (last.size !== before.size || last.mtimeMs !== before.mtimeMs) { await fsp.rm(target, { force: true }); return 0; }
    await fsp.rm(row.file);
    return Math.max(0, before.blocks * 512 - packed.blocks * 512);
  } finally { await fsp.rm(temp, { force: true }); }
}
