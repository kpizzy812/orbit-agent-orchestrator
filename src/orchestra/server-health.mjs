import { readFileSync, readdirSync } from 'node:fs';
import { freemem, totalmem } from 'node:os';

// Is there room on this machine for one more session? And is a silent one still doing something?
const GB = 1024 ** 3;

export function memory(read = () => readFileSync('/proc/meminfo', 'utf8')) {
  try {
    const kb = key => Number(new RegExp(`^${key}:\\s+(\\d+)`, 'm').exec(text)?.[1]) * 1024;
    const text = read();
    const free = kb('MemAvailable'), total = kb('MemTotal');
    if (free >= 0 && total > 0) return { free, total };
  } catch {}
  return { free: freemem(), total: totalmem() }; // no /proc: the cache counts as used, which errs on the safe side
}

// ORBIT_SHIFT_MIN_FREE_MEM_GB; default: the larger of 2 GB and a tenth of the memory.
export function minFreeMemory(total, env = process.env) {
  const own = Number.parseFloat(env.ORBIT_SHIFT_MIN_FREE_MEM_GB);
  return Number.isFinite(own) && own >= 0 ? own * GB : Math.max(2 * GB, total / 10);
}

// -> null | { reason: 'memory' | 'disk' | 'heavy', text? }
export function serverHold({ mem = memory(), env = process.env, disk = null, heavyFull = false } = {}) {
  if (mem.free < minFreeMemory(mem.total, env)) return { reason: 'memory', free: Math.round(mem.free / GB * 10) / 10 };
  if (disk) return { reason: 'disk', text: disk };
  return heavyFull ? { reason: 'heavy' } : null;
}

// CPU ticks spent so far by a process, its descendants and the children they have already reaped.
export function treeCpu(root, { list = () => readdirSync('/proc').filter(x => /^\d+$/.test(x)), read = pid => readFileSync(`/proc/${pid}/stat`, 'utf8') } = {}) {
  if (!Number.isSafeInteger(root) || root <= 1) return null;
  const rows = new Map();
  try {
    for (const pid of list()) {
      try {
        const stat = read(pid);
        const f = stat.slice(stat.lastIndexOf(')') + 2).split(' '); // f[0] = state, f[1] = ppid, f[11..14] = utime stime cutime cstime
        rows.set(Number(pid), { parent: Number(f[1]), cpu: f.slice(11, 15).reduce((sum, x) => sum + Number(x), 0) });
      } catch {}
    }
  } catch { return null; }
  if (!rows.has(root)) return null;
  const children = new Map();
  for (const [pid, { parent }] of rows) children.set(parent, [...(children.get(parent) || []), pid]);
  let total = 0;
  const seen = new Set(), queue = [root];
  while (queue.length) {
    const pid = queue.pop();
    if (seen.has(pid)) continue;
    seen.add(pid);
    total += rows.get(pid)?.cpu || 0;
    queue.push(...(children.get(pid) || []));
  }
  return total;
}
