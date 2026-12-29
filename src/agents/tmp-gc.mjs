// Old entries of /tmp left by our tasks. /tmp is shared with everything else on the server, so an entry counts as ours only
// with a proof: a session journal names it and it was made while that session ran, or its name is `<prefix>XXXXXX` with a
// prefix the code of our projects passes to mkdtemp/mktemp. Whatever has no proof is counted and left alone.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import readline from 'node:readline';

const fsp = fs.promises;
const DAY = 24 * 3600e3, HOUR = 3600e3;
const NAMES_KEEP_MS = 45 * DAY;
// Sockets of the system and of tools that keep running, locks and pid files: never ours to remove.
const SYSTEM = /^(?:\.(?:X|ICE|XIM|font|Test)|systemd-|snap|tmux-|ssh-|dbus-|docker|runc|containerd|claude-\d)|\.(?:sock|lock|pid)$/i;
// Code with no git around it may be the only copy of somebody's work. Installed packages and build output are not such code.
const CODE = /\.(?:[cm]?[jt]sx?|py|rs|go|php|rb|java|kt|swift|cc?|cpp|hpp|h|cs|gd|lua|sh|sql|vue|svelte)$/i;
const MADE = new Set(['node_modules', 'venv', '.venv', 'site-packages', '__pycache__', '.cache', 'dist', 'build']);
const TOOL_PREFIXES = ['playwright-artifacts-', 'playwright_chromiumdev_profile-', 'playwright_firefoxdev_profile-', 'puppeteer_dev_chrome_profile-'];
const RANDOM_TAIL = /^(.{2,}?)([A-Za-z0-9_]{6,12})$/;

/** Lines of a child process; a missing program or an exit code of grep "nothing found" is an empty answer. */
async function lines(cmd, args, onLine) {
  const child = spawn('nice', ['-n', '19', cmd, ...args], { stdio: ['ignore', 'pipe', 'ignore'] });
  const gone = new Promise((resolve) => { child.once('close', resolve); child.once('error', resolve); });
  for await (const line of readline.createInterface({ input: child.stdout, crlfDelay: Infinity })) onLine(line);
  await gone;
}

async function journals(dirs) {
  const files = [];
  const walk = async (dir) => {
    for (const e of await fsp.readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const file = path.join(dir, e.name);
      if (e.isDirectory()) await walk(file);
      else if (e.isFile() && e.name.endsWith('.jsonl')) { const st = await fsp.stat(file).catch(() => null); if (st) files.push({ file, from: st.birthtimeMs || st.mtimeMs, to: st.mtimeMs }); }
    }
  };
  for (const dir of dirs) await walk(dir);
  return files;
}

/**
 * What the session journals call /tmp/<name>, with the time the session ran: { name: [[from, to], ...] }.
 * `cache` is a JSON file: only journals changed since the last call are read. No text of a journal is kept, only the names.
 */
export async function journalNames(dirs, { cache = null, root = '/tmp', now = Date.now(), workers = 4 } = {}) {
  let known = null;
  try { known = cache && JSON.parse(fs.readFileSync(cache, 'utf8')); } catch {}
  const names = Object.assign(Object.create(null), known?.names);
  const since = known?.at || 0;
  const files = (await journals(dirs)).filter((j) => j.to >= since - HOUR && now - j.to < NAMES_KEEP_MS);
  const ran = new Map(files.map((j) => [j.file, [j.from, j.to]]));
  const batches = [];
  for (let i = 0; i < files.length; i += 40) batches.push(files.slice(i, i + 40).map((j) => j.file));
  const seen = new Set();
  const pattern = `${root.replace(/[.[\]*^$\\]/g, '\\$&')}/[A-Za-z0-9._-]{2,80}`;
  const work = async () => {
    for (let batch; (batch = batches.pop());) await lines('grep', ['-oHZaE', pattern, '--', ...batch], (line) => {
      const cut = line.indexOf('\0'), span = ran.get(line.slice(0, cut));
      if (cut < 0 || !span) return;
      const name = line.slice(cut + 1 + root.length + 1).replace(/\.+$/, ''), key = `${span[0]} ${name}`; // a full stop ends a sentence
      if (!name || seen.has(key)) return;
      seen.add(key);
      const spans = (names[name] ||= []), same = spans.find((s) => s[0] === span[0]);
      if (same) same[1] = Math.max(same[1], span[1]); else spans.push([...span]);
    });
  };
  await Promise.all(Array.from({ length: workers }, work));
  for (const [name, spans] of Object.entries(names)) {
    const left = spans.filter(([, to]) => now - to < NAMES_KEEP_MS);
    if (left.length) names[name] = left; else delete names[name];
  }
  if (cache) {
    fs.writeFileSync(`${cache}.tmp`, JSON.stringify({ at: now, names }), { mode: 0o600 });
    fs.renameSync(`${cache}.tmp`, cache);
  }
  return names;
}

/** Prefixes of temporary folders made by the code and the tests of our projects. */
export async function projectPrefixes(repos) {
  const found = new Set(TOOL_PREFIXES);
  for (const repo of repos) {
    if (!fs.existsSync(path.join(repo, '.git'))) continue;
    await lines('git', ['-C', repo, 'grep', '-hIE', 'mkdtemp|mktemp'], (line) => {
      for (const [, word] of line.slice(0, 2000).matchAll(/['"`/]([A-Za-z][A-Za-z0-9._-]{2,40}[-_.])(?:X{3,}|['"`$)])/g)) found.add(word);
    });
  }
  return found;
}

/**
 * Top-level entries of `root` some process works in, holds open, has mapped or names on its command line, or that are mounted
 * (also into a container). One pass over /proc for all of them. Null when /proc cannot be read: then nothing may be removed.
 */
export async function namesInUse(root = '/tmp') {
  const used = new Set();
  const note = (p) => { if (p.startsWith(`${root}/`)) used.add(p.slice(root.length + 1).split('/')[0]); };
  let pids;
  try { pids = (await fsp.readdir('/proc')).filter((p) => /^\d+$/.test(p)); } catch { return null; }
  const spaces = new Set();
  const look = async (pid) => {
    const at = (name) => `/proc/${pid}/${name}`;
    for (const name of ['cwd', 'exe', 'root']) note(await fsp.readlink(at(name)).catch(() => ''));
    if (Number(pid) !== process.pid) {
      for (const [p] of (await fsp.readFile(at('cmdline'), 'utf8').catch(() => '')).matchAll(/\/[^\0\s'"=:;,]+/g)) note(p);
    }
    for (const fd of await fsp.readdir(at('fd')).catch(() => [])) note(await fsp.readlink(at(`fd/${fd}`)).catch(() => ''));
    for (const [, p] of (await fsp.readFile(at('maps'), 'utf8').catch(() => '')).matchAll(/ (\/\S+)/g)) note(p);
    const space = await fsp.readlink(at('ns/mnt')).catch(() => '');
    if (!space || spaces.has(space)) return;
    spaces.add(space);
    for (const line of (await fsp.readFile(at('mountinfo'), 'utf8').catch(() => '')).split('\n')) { const f = line.split(' '); note(f[3] || ''); note(f[4] || ''); }
  };
  await Promise.all(Array.from({ length: 16 }, async () => { while (pids.length) await look(pids.pop()); }));
  return used;
}

/** Size, newest change and whether a git repository is inside. Links are not followed. */
async function measure(file, st) {
  const sum = { bytes: st.nlink > 1 && !st.isDirectory() ? 0 : st.blocks * 512, newest: st.mtimeMs, git: false, special: st.isSocket() || st.isFIFO(), foreign: false, code: !st.isDirectory() && CODE.test(file) };
  if (!st.isDirectory()) return sum;
  const stack = [[file, false]];
  while (stack.length) {
    const [dir, made] = stack.pop();
    for (const e of await fsp.readdir(dir, { withFileTypes: true }).catch(() => { sum.foreign = true; return []; })) {
      const at = path.join(dir, e.name), s = await fsp.lstat(at).catch(() => null);
      if (!s) continue;
      if (e.name === '.git') sum.git = true;
      if (s['dev'] !== st['dev'] || s.uid !== st.uid) sum.foreign = true; // a mount or somebody else's files
      if (s.isSocket() || s.isFIFO()) sum.special = true;
      sum.newest = Math.max(sum.newest, s.mtimeMs);
      if (!made && s.isFile() && CODE.test(e.name)) sum.code = true;
      if (s.isDirectory()) stack.push([at, made || MADE.has(e.name)]); else if (s.nlink === 1) sum.bytes += s.blocks * 512;
    }
  }
  return sum;
}

/**
 * Entries of `root` older than `olderMs`, by what is known about them: stale (ours, unused: may go) and the ones that stay with
 * the reason: unknown (no proof), used (a process has it), git (a repository a session worked in: may hold commits),
 * source (code outside any repository: may be the only copy), special.
 */
export async function staleTmp({ root = '/tmp', names = {}, prefixes = new Set(), olderMs = 3 * DAY, now = Date.now(), uid = process.getuid?.(), used = null } = {}) {
  const out = { stale: [], kept: [] };
  used ||= await namesInUse(root);
  if (!used) return out;
  for (const name of await fsp.readdir(root)) {
    const file = path.join(root, name), st = await fsp.lstat(file).catch(() => null);
    if (!st || SYSTEM.test(name) || st.uid !== uid || !(st.isDirectory() || st.isFile()) || now - st.mtimeMs < olderMs) continue;
    const m = await measure(file, st);
    if (now - m.newest < olderMs) continue;
    const row = { path: file, bytes: m.bytes, newest: m.newest };
    const made = RANDOM_TAIL.exec(name), bySuffix = [...(made ? prefixes : [])].some((p) => name.startsWith(p) && /^[A-Za-z0-9_]{6,12}$/.test(name.slice(p.length)));
    const born = st.birthtimeMs || st.mtimeMs;
    const bySession = Object.hasOwn(names, name) && names[name].some(([from, to]) => born >= from - HOUR && born <= to + HOUR);
    const why = used.has(name) ? 'used' : m.special || m.foreign ? 'special' : !bySuffix && !bySession ? 'unknown' : m.git ? (bySuffix ? null : 'git') : m.code ? 'source' : null;
    if (why) out.kept.push({ ...row, why }); else out.stale.push({ ...row, by: bySuffix ? 'prefix' : 'session' });
  }
  for (const list of Object.values(out)) list.sort((a, b) => b.bytes - a.bytes);
  return out;
}

/** Removes what staleTmp listed. Use and age are looked at once more: the listing may be minutes old. */
export async function removeStaleTmp(stale, { root = '/tmp', olderMs = 3 * DAY, now = Date.now(), onRemoved = () => {} } = {}) {
  let removed = 0, bytes = 0;
  for (let i = 0; i < stale.length; i += 200) {
    const used = await namesInUse(root);
    if (!used) break;
    for (const row of stale.slice(i, i + 200)) {
      const name = path.basename(row.path), st = await fsp.lstat(row.path).catch(() => null);
      if (!st || path.dirname(row.path) !== root || used.has(name) || now - (await measure(row.path, st)).newest < olderMs) continue;
      try { await fsp.rm(row.path, { recursive: true, force: true }); removed++; bytes += row.bytes; onRemoved(row); }
      catch (err) { console.error('Old temporary files:', err.message); }
    }
  }
  return { removed, bytes };
}
