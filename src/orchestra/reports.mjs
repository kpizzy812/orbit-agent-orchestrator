import { mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Full agent reports live on disk (<state dir>/reports/<reportId>.md); notifications carry "head + tail" and the id.
export const PAGE = 3500;
const KEEP_FILES = 300;
const KEEP_MS = 30 * 24 * 3_600_000;
const SERVICE_MAX = 200;
const ID = /^[A-Za-z0-9_-]{3,80}$/;

// Keep the beginning and the end (the outcome is usually at the end). `marker(omitted)` renders the cut.
export function headTail(text, limit, marker = omitted => `\n…[${omitted}]…\n`, headShare = 0.4) {
  text = String(text ?? '');
  if (text.length <= limit) return text;
  const mark = marker(text.length - limit);
  const room = Math.max(0, limit - mark.length);
  const head = Math.floor(room * headShare);
  const tail = room - head;
  let h = text.slice(0, head), tl = tail ? text.slice(-tail) : '';
  if (/[\uD800-\uDBFF]$/.test(h)) h = h.slice(0, -1);
  if (/^[\uDC00-\uDFFF]/.test(tl)) tl = tl.slice(1);
  return h + mark + tl;
}

// A final message that is only a service line ("commit done"): short, no structure.
export function isServiceMessage(text) {
  const body = String(text ?? '').replace(/^MEMORY \{.*\}$/gm, '').trim();
  return body.length < SERVICE_MAX && !/\n\s*\n|^\s*(?:[-*#]|\d+[.)])\s/m.test(body);
}

// If the final message is a service line and the agent said more before it, the earlier substantive text is the report.
export function pickAnswer(final, streamed) {
  const last = String(final ?? '').trim();
  const all = String(streamed ?? '').trim();
  if (!last || !all || !isServiceMessage(last)) return last;
  const before = all.endsWith(last) ? all.slice(0, -last.length).trim() : all;
  if (before.length < 400) return last;
  let tail = before.slice(-6000);
  const gap = tail.indexOf('\n\n');
  if (before.length > 6000 && gap > 0 && gap < 1500) tail = tail.slice(gap + 2);
  return `${tail.trim()}\n\n${last}`;
}

export function createReports(dir, { now = Date.now } = {}) {
  const root = dir ? join(dir, 'reports') : null;
  function prune() {
    try {
      const files = readdirSync(root).map(name => ({ name, at: statSync(join(root, name)).mtimeMs })).sort((a, b) => b.at - a.at);
      for (const [i, f] of files.entries()) if (i >= KEEP_FILES || now() - f.at > KEEP_MS) unlinkSync(join(root, f.name));
    } catch { /* best effort */ }
  }
  return {
    // Returns reportId, or null when there is no state dir / the write failed (the notification then keeps its cut text).
    save(taskId, text) {
      if (!root) return null;
      const id = `r-${String(taskId ?? 'x').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24) || 'x'}-${now().toString(36)}`;
      try {
        mkdirSync(root, { recursive: true, mode: 0o700 });
        writeFileSync(join(root, `${id}.md`), String(text), { mode: 0o600, flag: 'wx' });
        prune();
        return id;
      } catch { return null; }
    },
    read(id, page = 1) {
      if (!root || typeof id !== 'string' || !ID.test(id)) throw Object.assign(new Error('Unknown report.'), { status: 400 });
      let full;
      try { full = readFileSync(join(root, `${id}.md`), 'utf8'); } catch { throw Object.assign(new Error('Unknown report.'), { status: 400 }); }
      const pages = Math.max(1, Math.ceil(full.length / PAGE));
      const n = Number.isInteger(page) && page >= 1 ? Math.min(page, pages) : 1;
      return { id, page: n, pages, chars: full.length, text: full.slice((n - 1) * PAGE, n * PAGE) };
    },
  };
}
