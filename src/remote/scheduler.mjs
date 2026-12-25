// Pure placement rules: numbers in, a host out. Measurements come from probe() / localProbe().
import fs from 'node:fs';
import os from 'node:os';

export const RECENT_MS = 2 * 60_000;  // the load average does not show a session yet that started this recently
const HEAVY_CORES = 4;
const REMOTE_MARGIN = 0.15;           // synchronisation has a price: a host must be clearly better than the master

export function localProbe(dir, { fsApi = fs, osApi = os } = {}) {
  const cores = osApi.cpus().length || 1;
  let diskPct = 0;
  try { const s = fsApi.statfsSync(dir); diskPct = Math.ceil(100 * (1 - s.bavail / (s.blocks - s.bfree + s.bavail))); } catch { /* unknown */ }
  return { cores, load: osApi.loadavg()[0], diskPct };
}

const projected = (probe, recent, heavy) => (probe.load + recent + (heavy ? HEAVY_CORES : 1)) / probe.cores;
const diskPenalty = pct => Math.max(0, (pct - 70) / 30);

// Tools the task needs. A heavy task may turn to any of them; the words of a light one only add to that.
export function needs(text = '', heavy = false) {
  if (heavy) return ['blender', 'browser'];
  const s = String(text);
  return [/\bblender\b/i.test(s) && 'blender', /\b(?:playwright|puppeteer|chromium|headless|browser|e2e)\b/i.test(s) && 'browser'].filter(Boolean);
}

// Why a host cannot take the task now, or null. `tools` in a probe is what was found there.
export function refusal(host, probe, { sessions = 0, recent = 0, heavy = false, heavySessions = 0, need = [] } = {}) {
  if (!probe) return 'unreachable';
  if (probe.uid === 0) return 'root login';
  if (probe.missing) return `missing: ${probe.missing}`;
  for (const key of ['uid', 'cores', 'load', 'memMb', 'diskPct']) if (!Number.isFinite(probe[key])) return 'unreadable probe';
  if (sessions >= host.maxSessions) return 'session limit';
  if (heavy && heavySessions >= host.maxHeavy) return 'heavy limit';
  const lacking = typeof probe.tools === 'string' ? need.filter(tool => !probe.tools.split(' ').includes(tool)) : [];
  if (lacking.length) return `no ${lacking.join(', ')}`;
  if (probe.diskPct >= host.diskMax - (heavy ? 5 : 0)) return 'disk';
  if (probe.memMb < host.minFreeMb * (heavy ? 2 : 1)) return 'memory';
  if ((probe.load + recent) / probe.cores >= host.maxLoad * (heavy ? 0.75 : 1)) return 'load';
  return null;
}

// candidates: [{ host, probe, sessions, recent }]. Returns { host: host|null, why: { id: reason|score } }; null = the master.
// inOrder: the first host that can take the task wins, in the order of the registry, and the master is the last resort.
export function choose({ candidates, local, heavy = false, need = [], inOrder = false }) {
  const here = projected(local.probe, local.recent || 0, heavy) + diskPenalty(local.probe.diskPct);
  const why = { local: here };
  let best = null, bestScore = here - REMOTE_MARGIN;
  for (const c of candidates) {
    const reason = refusal(c.host, c.probe, { ...c, heavy, need });
    if (reason) { why[c.host.id] = reason; continue; }
    if (inOrder) return { host: c.host, why };
    const score = projected(c.probe, c.recent || 0, heavy) + 0.3 * (c.sessions || 0) / c.host.maxSessions + diskPenalty(c.probe.diskPct);
    why[c.host.id] = score;
    if (score < bestScore) { best = c.host; bestScore = score; }
  }
  return { host: best, why };
}
