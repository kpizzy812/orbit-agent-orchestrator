// Per-turn context metrics: one JSON line per leader turn in <state dir>/context-metrics.jsonl (spec §7, §9).
// Only sizes, kinds and block ids are written, never prompt text.
import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';

const MAX_BYTES = 2 * 1024 * 1024;
export function createContextLog(dir, { now = Date.now, log = null } = {}) {
  const file = dir ? join(dir, 'context-metrics.jsonl') : null;
  return {
    file,
    write(entry) {
      const line = JSON.stringify({ at: now(), ...entry });
      if (log) log(line);
      if (!file) return;
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        try { if (statSync(file).size > MAX_BYTES) renameSync(file, `${file}.1`); } catch { /* first write */ }
        appendFileSync(file, `${line}\n`, { mode: 0o600 });
      } catch { /* metrics are best effort */ }
    },
  };
}
