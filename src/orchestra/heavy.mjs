import { cpus } from 'node:os';
import { data } from '../i18n.mjs';

// Heavy tasks (headless browser, render, Blender, long test suites) are limited by a semaphore: MAX_HEAVY at a time,
// the rest wait in a persistent queue (state.orchestra.heavyQueue) and start by themselves as slots free up.
const HEAVY = /\b(?:playwright|puppeteer|chromium|headless|e2e|end-to-end|lighthouse|selenium|cypress|blender|renders?|rendering|docker build|browser tests?|full test suite|long[- ]running tests?)\b/iu;
export const HEAVY_SLOT_TTL = 4 * 3_600_000; // a slot whose task never reported back is released after this

export const looksHeavy = text => data('orchestra.heavy', HEAVY).test(String(text ?? ''));

// ORBIT_MAX_HEAVY overrides; else max(1, floor(cores / 4)).
export function defaultMaxHeavy(env = process.env, cores = cpus().length) {
  const n = Number.parseInt(env.ORBIT_MAX_HEAVY, 10);
  return Number.isInteger(n) && n >= 1 ? Math.min(n, 64) : Math.max(1, Math.floor((cores || 1) / 4));
}

// Slots in use: delegated heavy tasks that have started and have not reported back (and are not stale). A task asleep
// until the reset of a limit (`asleep`: watch ids) runs nothing on the server and holds no slot until it wakes.
export function heavyInUse(watch, now, asleep = new Set()) {
  return Object.entries(watch || {}).filter(([id, w]) => w.heavy && !w.queued && !asleep.has(id) && now - w.at < HEAVY_SLOT_TTL).length;
}
