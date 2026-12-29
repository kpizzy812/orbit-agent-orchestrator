// What fills the disk: once an hour the free space and the size of the large parts are written down, kept for 30 days.
// The growth over a day and a week names the main culprit, and the owner is warned before the room runs out.
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { t } from '../i18n.mjs';
import { diskRoom, formatGb } from './git-workspaces.mjs';

const run = promisify(execFile);
const HOUR = 3600e3;
const KEEP_MS = 30 * 24 * HOUR;
const RATE_WINDOW_MS = 6 * HOUR, RATE_MIN_SPAN_MS = 2 * HOUR;
const WARN_HOURS = 24, CALM_HOURS = 48;

/** Idle-priority `du` in its own process: the walk never holds the event loop and yields the disk to the tasks. */
async function sizeOf(dir, timeout = 15 * 60_000) {
  if (!fs.existsSync(dir)) return null;
  let out = '';
  const options = { encoding: 'utf8', timeout };
  try { out = (await run('nice', ['-n', '19', 'du', '-xsk', dir], options)).stdout; }
  catch (err) { if (err.killed) return null; out = err.stdout || ''; } // files that vanish during the walk make du exit with 1
  const kb = Number(out.split('\t')[0]);
  return out && Number.isFinite(kb) ? kb * 1024 : null;
}

/** The parts worth naming: working copies by project and the usual large folders. */
export function diskParts({ worktrees, projects }) {
  let copies = [];
  try { copies = fs.readdirSync(worktrees, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => [`copies/${e.name}`, path.join(worktrees, e.name)]); } catch {}
  return [...copies, ['docker', '/var/lib/docker'], ['containerd', '/var/lib/containerd'], ['projects', projects], ['/tmp', '/tmp']];
}

export function readHistory(file) {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').flatMap((line) => { try { const x = JSON.parse(line); return x?.at ? [x] : []; } catch { return []; } });
  } catch { return []; }
}

export async function sampleDisk(file, parts, { now = Date.now(), measure = sizeOf, room = diskRoom } = {}) {
  const sizes = {};
  for (const [name, dir] of parts) {
    const size = await measure(dir);
    if (size !== null && size !== undefined) sizes[name] = size;
  }
  const { free, total } = room();
  const sample = { at: now, free, total, parts: sizes };
  const history = readHistory(file);
  const kept = [...history.filter((x) => now - x.at <= KEEP_MS), sample];
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (kept.length <= history.length) { // something expired: rewrite, else append
    fs.writeFileSync(`${file}.tmp`, kept.map((x) => `${JSON.stringify(x)}\n`).join(''), { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
  } else fs.appendFileSync(file, `${JSON.stringify(sample)}\n`, { mode: 0o600 });
  return kept;
}

/** Change over the window: used bytes and the part that grew most. Shorter history reports its real span. */
export function growth(history, windowMs) {
  const last = history.at(-1);
  const from = last && (history.findLast((x) => last.at - x.at >= windowMs) || history[0]);
  if (!from || from === last) return null;
  const top = Object.keys(last.parts).map((name) => [name, last.parts[name] - (from.parts[name] || 0)]).sort((a, b) => b[1] - a[1])[0];
  return { hours: Math.round((last.at - from.at) / HOUR), used: from.free - last.free, top: top && top[1] > 0 ? { name: top[0], bytes: top[1] } : null };
}

/** Hours until free space falls to `min` at the recent pace, or null when it does not shrink or too little is known. */
export function hoursLeft(history, min) {
  const last = history.at(-1);
  const from = last && history.find((x) => last.at - x.at <= RATE_WINDOW_MS);
  if (!from || last.at - from.at < RATE_MIN_SPAN_MS || from.free <= last.free) return null;
  return Math.max(0, last.free - min) / ((from.free - last.free) / (last.at - from.at)) / HOUR;
}

const signed = (bytes) => `${bytes < 0 ? '−' : '+'}${formatGb(Math.abs(bytes))}`;
export function growthLines(history) {
  const rows = [[growth(history, 24 * HOUR), 24], [growth(history, 7 * 24 * HOUR), 168]].filter(([g], i, all) => g && (!i || g.hours > (all[0][0]?.hours || 0)));
  return rows.map(([g]) => t('📈 Disk over {hours} h: {used}{top}', {
    hours: g.hours, used: signed(g.used), top: g.top ? t(', most: {name} {bytes}', { name: g.top.name, bytes: signed(g.top.bytes) }) : '' }));
}

/** The warning to send now, or null. `memo.warned` keeps it to one message until the danger has passed. */
export function diskWarning(history, min, memo) {
  const left = hoursLeft(history, min);
  if (left === null || left > CALM_HOURS) { memo.warned = false; return null; }
  if (left > WARN_HOURS || memo.warned) return null;
  return [t('⚠️ At the current pace the disk runs out of room for new tasks in about {hours} h: {free} free, {min} must stay free.', {
    hours: Math.max(1, Math.round(left)), free: formatGb(history.at(-1).free), min: formatGb(min) }), ...growthLines(history)].join('\n');
}

/** The share of the disk that should not be exceeded: ORBIT_DISK_TARGET_PERCENT, 80 by default, 0 = no warning. */
export function diskTarget(env = process.env) {
  const set = String(env.ORBIT_DISK_TARGET_PERCENT ?? '').trim();
  return (set && Number(set) >= 0 && Number(set) < 100 ? Number(set) : 80) / 100;
}

/**
 * The warning that the disk is fuller than the target, or null. One message when the target is passed and one for every further
 * 5 %; `memo.full` is the last step told and starts over once usage is 2 % below the target.
 */
export function fullWarning(room, history, memo, target = diskTarget()) {
  if (!target || !room.total) return null;
  if (room.used < target) { if (room.used < target - 0.02) memo.full = 0; return null; }
  const step = Math.floor((room.used - target) / 0.05 + 1e-9) + 1;
  if (step <= (memo.full || 0)) return null;
  const whole = room.free / (1 - room.used); // what df calls 100 %
  const parts = Object.entries(history.at(-1)?.parts || {}).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([name, bytes]) => `${name} ${formatGb(bytes)}`);
  return { step, text: [t('🟠 The disk is {percent} % full: {free} free. The target is at most {target} %, that takes {need} more.', {
    percent: Math.round(room.used * 100), free: formatGb(room.free), target: Math.round(target * 100), need: formatGb((room.used - target) * whole) }),
  parts.length ? t('Largest: {parts}', { parts: parts.join(', ') }) : '', ...growthLines(history)].filter(Boolean).join('\n') };
}
