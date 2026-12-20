// Codex rollout telemetry, read locally without a provider request or an auth file.
import fs from 'node:fs';
import path from 'node:path';

const DAY = 86_400_000;
const MAX_FILES = 12;
const TAIL_BYTES = 256 * 1024;
const ROLLOUT = /^rollout-\d{4}-\d{2}-\d{2}T[\d-]+-[\da-f-]+\.jsonl$/i;

function codexSnapshot(row, now) {
  const p = row?.payload;
  const r = p?.rate_limits;
  if (row?.type !== 'event_msg' || p?.type !== 'token_count' || !r || Array.isArray(r)
    || (r.limit_id != null && r.limit_id !== 'codex')) return null;
  const at = typeof row.timestamp === 'string' ? Date.parse(row.timestamp) : NaN;
  if (!Number.isFinite(at) || at > now) return null;
  const out = { at };
  // The weekly limit can be primary (for example on a weekly-only plan); slot order is not duration.
  for (const w of [r.primary, r.secondary]) {
    const key = w?.window_minutes === 300 ? 'fiveHour' : w?.window_minutes === 10080 ? 'week' : null;
    if (!key || out[key] || !Number.isFinite(w.used_percent) || w.used_percent < 0 || w.used_percent > 100) continue;
    out[key] = { used: w.used_percent / 100, resetsAt: Number.isFinite(w.resets_at) && w.resets_at > 0 ? w.resets_at * 1000 : null };
  }
  return out.fiveHour || out.week ? out : null;
}

// Read only recent, regular rollout files. No user text, model output, IDs, credits or other payloads leave this module.
function latestInFile(file, now) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || !stat.size) return null;
    const pos = Math.max(0, stat.size - TAIL_BYTES);
    const buf = Buffer.allocUnsafe(stat.size - pos);
    const read = fs.readSync(fd, buf, 0, buf.length, pos);
    let text = buf.toString('utf8', 0, read);
    if (pos > 0) {
      const firstBreak = text.indexOf('\n');
      if (firstBreak === -1) return null;
      text = text.slice(firstBreak + 1);
    }
    let best = null;
    for (const line of text.split('\n')) {
      if (!line.includes('"rate_limits"')) continue;
      try {
        const sample = codexSnapshot(JSON.parse(line), now);
        if (sample && (!best || sample.at >= best.at)) best = sample;
      } catch { /* tolerate a concurrent or partial write */ }
    }
    return best;
  } catch { return null; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

export function readCodexUsage(codexHome, now = Date.now()) {
  if (!codexHome) return null;
  const root = path.join(codexHome, 'sessions');
  const files = [];
  // Rollout files are grouped by their local start date. Include a day on either side of the week for timezone offsets.
  const dirs = new Map();
  const regularDir = (dir) => {
    if (!dirs.has(dir)) {
      try { dirs.set(dir, fs.lstatSync(dir).isDirectory()); } catch { dirs.set(dir, false); }
    }
    return dirs.get(dir);
  };
  if (!regularDir(root)) return null;
  for (let d = -1; d <= 8; d++) {
    const [y, m, day] = new Date(now - d * DAY).toISOString().slice(0, 10).split('-');
    const year = path.join(root, y), month = path.join(year, m), dir = path.join(month, day);
    if (!regularDir(year) || !regularDir(month) || !regularDir(dir)) continue;
    try {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!e.isFile() || !ROLLOUT.test(e.name)) continue;
        const file = path.join(dir, e.name);
        files.push({ file, modified: fs.lstatSync(file).mtimeMs });
      }
    } catch { /* cache may be absent, unreadable or moving */ }
  }
  files.sort((a, b) => b.modified - a.modified);
  let newest = null;
  for (const { file } of files.slice(0, MAX_FILES)) {
    const sample = latestInFile(file, now);
    if (sample && (!newest || sample.at > newest.at)) newest = sample;
  }
  return newest;
}
