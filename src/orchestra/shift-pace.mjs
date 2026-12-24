import { LIMIT_DEFAULTS, isCurrentUsage } from '../bot/limit-queue.mjs';

// The pace of the night shift: how many sessions each Claude account may carry right now. Pure functions, no state.
// Both windows are looked at. While a window has room the owner's floor is kept; close to the ceiling the number goes
// down step by step, so the sessions finish one after another instead of stopping all at once; above the floor a
// session is added only when the window would otherwise reset with much of it unspent.
const HOUR = 3_600_000;
export const WINDOWS = Object.freeze({
  fiveHour: { length: 5 * HOUR, ceiling: LIMIT_DEFAULTS.maxUtil, taper: LIMIT_DEFAULTS.maxUtil - 0.1 },
  week: { length: 7 * 24 * HOUR, ceiling: LIMIT_DEFAULTS.maxUtilWeek, taper: LIMIT_DEFAULTS.maxUtilWeek - 0.05 },
});
export const EXTRA_GAP_MS = 5 * 60_000; // between two starts above the floor: the reading must catch up with the first one
const BEHIND = 0.05;

// One window -> { room: 'none' | 'taper' | 'pace' | 'behind' | 'unknown', slots, resetsAt }
export function windowRoom(kind, usage, now, { floor, max }) {
  const spec = WINDOWS[kind], w = usage?.[kind];
  if (!isCurrentUsage(w, now, w?.at ?? usage?.at)) return { room: 'unknown', slots: floor, resetsAt: null };
  const resetsAt = Number.isFinite(w.resetsAt) ? w.resetsAt : null;
  if (w.used >= spec.ceiling) return { room: 'none', slots: 0, resetsAt };
  if (w.used >= spec.taper) return { room: 'taper', slots: Math.max(1, Math.ceil(floor * (spec.ceiling - w.used) / (spec.ceiling - spec.taper))), resetsAt };
  // How much of the window should be spent by now to reach the ceiling exactly at the reset.
  const elapsed = resetsAt ? Math.min(1, Math.max(0, 1 - (resetsAt - now) / spec.length)) : null;
  const behind = elapsed !== null && w.used + BEHIND < elapsed * spec.ceiling;
  return { room: behind ? 'behind' : 'pace', slots: behind ? max : floor, resetsAt };
}

export function accountRoom(account, now, limits) {
  if (account.limitedUntil > now) return { slots: 0, until: account.limitedUntil, extra: false };
  const five = windowRoom('fiveHour', account.usage, now, limits), week = windowRoom('week', account.usage, now, limits);
  const full = [five, week].filter(w => !w.slots);
  // Above the floor only on a known, lagging 5-hour window and a week that is not running ahead.
  const extra = five.room === 'behind' && week.room !== 'taper' && week.room !== 'none';
  return { slots: extra ? five.slots : Math.min(five.slots, week.slots, limits.floor), extra, taper: five.room === 'taper' || week.room === 'taper',
    until: full.length ? Math.max(...full.map(w => w.resetsAt || 0)) || null : null };
}

// accounts: [{ id, reserve, usage, limitedUntil, running, total }] in the order they are spent (the reserve, if allowed,
// last). `running` counts the sessions of the shift; close to a ceiling every session (`total`) counts, whoever started it.
// -> { account, reserve } for the next start, or { wait, until } when every account is at its pace.
export function nextSeat(accounts, { now, floor, max, working, lastStartAt = 0 }) {
  const rooms = accounts.map(a => ({ a, ...accountRoom(a, now, { floor, max }) }));
  const free = rooms.find(r => (r.taper ? r.a.total ?? r.a.running : r.a.running) < r.slots);
  const soonest = Math.min(...rooms.filter(r => !r.slots && r.until).map(r => r.until));
  const until = Number.isFinite(soonest) ? soonest : null;
  if (!free) return { wait: rooms.some(r => r.slots) ? 'pace' : 'limits', until };
  if (working >= floor) {
    // Never extra work on the reserve: it fills the gap to the floor and no more.
    if (free.a.reserve || !free.extra) return { wait: 'floor', until };
    if (now - lastStartAt < EXTRA_GAP_MS) return { wait: 'gap', until: lastStartAt + EXTRA_GAP_MS };
  }
  return { account: free.a.id, reserve: Boolean(free.a.reserve) };
}
