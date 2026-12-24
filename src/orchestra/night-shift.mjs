import { randomUUID } from 'node:crypto';
import { t } from '../i18n.mjs';
import { isCurrentUsage } from '../bot/limit-queue.mjs';
import { nextTime, validTime } from './night.mjs';
import { nextSeat } from './shift-pace.mjs';
import { serverHold, treeCpu } from './server-health.mjs';
import { PICTURES_MAX, dropPictures, keepPicture } from './shift-pictures.mjs';

// The night shift: until a time the owner names, at least `floor` sessions work through the accepted backlog. A finished
// task is followed by the next one at once. The rules of autonomy (local work only, approvals, project weights) stay as
// they are; this module only decides when one more session may start, notices the dead ones and reports at the end.
const MINUTE = 60_000, HOUR = 60 * MINUTE;
export const SHIFT = Object.freeze({ floor: 3, floorMax: 6, maxSessions: 12, minLength: 10 * MINUTE, maxLength: 24 * HOUR });
const SILENT = 30 * MINUTE;            // no output and no CPU for this long: the session is stuck
const PULSE = 5 * MINUTE;              // how often the CPU of a silent session is compared
const WORKING_CPU = 0.03;              // an idle CLI spends far less, a silent build or test far more
const SUMMARY_TRIES = 5, SUMMARY_RETRY = 2 * MINUTE, KEEP_OPEN = 24 * HOUR;
const START_PAUSE = 2 * MINUTE;        // after a task that could not start
const FAIL_ROW = 3, FAIL_PAUSE = 30 * MINUTE, FAIL_PAUSE_MAX = 4 * HOUR; // failures in a row: the cause is not in the tasks
const requireThat = (ok, message) => { if (!ok) throw Object.assign(new Error(message), { status: 400 }); };

// load(): { accounts: rows of shift-pace or null (no windows to pace by), working, runs: [{ runId, heardAt, pid, remote }] }
// launch(options) starts one accepted task: { item, status } or { item: null, reason }; report(shift) sends the summary.
export function createNightShift({ s, now, save, dir = null, store, visible, policy, load = () => ({ accounts: null, working: 0, runs: [] }), launch, stopRun = () => {}, report,
  heavyFull = () => false, disk = () => null, grant = null, hold = serverHold, cpu = treeCpu }) {
  const record = () => s.shift || null;
  const id = () => record()?.id || null;
  const endOf = shift => shift.endedAt || shift.until;
  const active = () => { const x = record(); return Boolean(x && !x.cancelled && !x.endedAt && now() < x.until); };
  // Nothing new in the last part of the shift: what starts there would not be ready by its end.
  const claiming = () => { const x = record(); return active() && now() < x.until - Math.min(30 * MINUTE, (x.until - x.startedAt) / 10); };
  const covers = project => !record()?.projects || record().projects.includes(project);
  const items = () => store.read().items.filter(x => x.shift && x.shift === id());
  const pending = () => { const x = record(); return Boolean(x && !x.cancelled && !active() && !x.summary?.sent && (x.summary?.attempts || 0) < SUMMARY_TRIES); };
  // Autonomy keeps working for the shift until its results are delivered, also when it is off otherwise.
  const holding = () => {
    const x = record();
    if (!x || x.cancelled) return false;
    return active() || (now() - endOf(x) < KEEP_OPEN && (pending() || items().some(i => ['running', 'ready'].includes(i.status))));
  };
  const max = () => Math.min(SHIFT.maxSessions, record().floor * 2);
  const reading = row => Object.fromEntries(['fiveHour', 'week'].map(k => [k, isCurrentUsage(row.usage?.[k], now(), row.usage?.[k]?.at ?? row.usage?.at) ? Math.round(row.usage[k].used * 100) : null]));
  const readings = () => Object.fromEntries((load().accounts || []).map(row => [row.id, { ...reading(row), reserve: Boolean(row.reserve) }]));

  // Accepts 'HH:MM' (the next time the clock shows it) or a moment in milliseconds.
  function moment(value) {
    if (value === undefined || value === null || value === '') return nextTime(policy().to, policy().tz, now());
    if (Number.isSafeInteger(value)) return value;
    requireThat(validTime(value), t('Expected the end time as HH:MM.'));
    return nextTime(value, policy().tz, now());
  }
  function start({ until, floor, projects } = {}, via = 'owner') {
    const running = active() ? record() : null;
    const end = until === undefined && running ? running.until : moment(until);
    requireThat(end - now() >= SHIFT.minLength && end - now() <= SHIFT.maxLength, t('The shift must end between 10 minutes and 24 hours from now.'));
    const count = floor ?? running?.floor ?? SHIFT.floor;
    requireThat(Number.isInteger(count) && count >= 1 && count <= SHIFT.floorMax, t('Expected from 1 to {max} sessions.', { max: SHIFT.floorMax }));
    const keys = projects === undefined ? running?.projects ?? null : projects === null || !projects.length ? null : [...new Set(projects)];
    requireThat(!keys || (Array.isArray(keys) && keys.length <= 50 && keys.every(key => visible(key))), t('Project not available to the orchestrator.'));
    if (running) Object.assign(running, { until: end, floor: count, projects: keys });
    else {
      if (record()) dropPictures(dir, id());
      s.shift = { id: randomUUID(), startedAt: now(), until: end, floor: count, projects: keys, via, usage: {}, runs: {}, starts: 0, restarts: 0, other: [], pictures: [] };
      s.shift.usage = readings();
    }
    save();
    store.note({ kind: 'schedule', project: null, text: running ? 'Night shift changed' : 'Night shift started', why: `At least ${count} session(s)` });
    void pump();
    return view();
  }
  const closeReserve = () => { if (grant?.until?.()) grant.set(null); };
  // Nothing new starts; what is running finishes. The summary follows at the next tick.
  function stop() {
    closeReserve(); // also a permission given without a shift, or longer than it
    if (!active()) return false;
    record().endedAt = now();
    save();
    store.note({ kind: 'schedule', project: null, text: 'Night shift ended by the owner' });
    return true;
  }
  // Background work was switched off altogether: no summary, nothing more from this shift.
  function cancel() {
    closeReserve();
    const x = record();
    if (!x || x.cancelled || !holding()) return;
    x.cancelled = true;
    x.endedAt ||= now();
    dropPictures(dir, x.id);
    save();
  }
  // The owner's permission to use the reserve account as well, for tasks of the shift only (claude-pool.mjs keeps it).
  function allowReserve(until) {
    requireThat(grant?.reserve?.(), t('No reserve Claude account is configured.'));
    if (until === null) { grant.set(null); return view(); }
    const end = until === undefined && active() ? record().until : moment(until);
    requireThat(end > now() && end - now() <= SHIFT.maxLength && grant.set(end), t('The permission must end within the next 24 hours.'));
    store.note({ kind: 'schedule', project: null, text: 'Reserve account allowed for the shift', why: `Until ${new Date(end).toISOString()}` });
    if (active()) void pump();
    return view();
  }

  function setHold(reason, until = null) {
    const x = record();
    if ((x.hold?.reason || null) === (reason || null) && (x.hold?.until || null) === (until || null)) return;
    if (reason) x.hold = { reason, since: now(), ...(until ? { until } : {}) }; else delete x.hold;
    save();
  }
  async function startOne() {
    const x = record();
    if (now() < (x.pauseUntil || 0)) { if (x.failRow >= FAIL_ROW) setHold('failing', x.pauseUntil); return false; }
    const bad = hold({ disk: disk(), heavyFull: heavyFull() });
    if (bad) { setHold(bad.reason); return false; }
    const { accounts, working } = load();
    if (working >= max() || items().filter(i => i.status === 'running').length >= max()) { setHold(null); return false; }
    const seat = accounts?.length ? nextSeat(accounts, { now: now(), floor: x.floor, max: max(), working, lastStartAt: x.lastStartAt }) : { any: true };
    // Above the floor only the pace of a Claude window asks for more.
    if (working >= x.floor && !seat.account) { setHold(null); return false; }
    const out = await launch({ id: x.id, covers, seat, others: working < x.floor });
    if (record() !== x) return false;
    if (!out?.item) { setHold(seat.wait === 'limits' ? 'limits' : out?.reason || seat.wait || 'empty', seat.wait ? seat.until : null); return false; }
    if (out.status === 'failed') { x.pauseUntil = now() + START_PAUSE; save(); return false; }
    x.starts++;
    x.lastStartAt = now();
    setHold(null);
    save();
    return true;
  }
  // One pump at a time, one start at a time: every start makes a working copy first.
  let pumping = null, again = false;
  function pump() {
    if (!claiming()) return Promise.resolve();
    if (pumping) { again = true; return pumping; }
    pumping = (async () => {
      try { do { again = false; while (claiming() && await startOne()); } while (again && claiming()); }
      catch (error) { console.error('Night shift:', error?.message); }
      finally { pumping = null; }
    })();
    return pumping;
  }

  // Output or CPU is a sign of life. A task without either is restarted once, then it goes to the summary.
  const pulses = new Map();
  function alive(run) {
    const limit = run.remote ? 2 * SILENT : SILENT;
    const p = pulses.get(run.runId);
    const quiet = now() - Math.max(run.heardAt, p?.aliveAt || 0);
    if (quiet < limit / 3 && !p) return true;
    if (now() - run.heardAt < limit / 3) { pulses.delete(run.runId); return true; }
    if (!run.remote && (!p || now() - p.at >= PULSE)) {
      const spent = cpu(run.pid);
      // Fewer ticks than before: a child of the process has ended, so something was going on.
      const busy = p && spent !== null && p.cpu !== null && Math.abs(spent - p.cpu) / 100 >= WORKING_CPU * (now() - p.at) / 1000;
      pulses.set(run.runId, { cpu: spent, at: now(), aliveAt: busy ? now() : p?.aliveAt || 0 });
      if (busy) return true;
    }
    return quiet < limit;
  }
  function restart(item, reason) {
    const note = reason === 'stuck' ? 'The previous session went silent and was stopped.' : 'The previous session was lost.';
    const row = store.requeue(item.id, item.run.id, { reason, note: `${note}${item.run.branch ? ` Its unfinished work may be in the local branch ${item.run.branch}.` : ''}` });
    if (row && record()) { record().restarts = (record().restarts || 0) + 1; save(); }
    pulses.delete(item.run.id);
    return Boolean(row);
  }
  function checkStuck() {
    const runs = new Map((load().runs || []).map(r => [r.runId, r]));
    for (const key of pulses.keys()) if (!runs.has(key)) pulses.delete(key);
    for (const item of items()) {
      const run = item.status === 'running' && item.run && runs.get(item.run.id);
      if (!run || alive(run)) continue;
      // The state first: the stopped process then reports for a run that is no longer the current one.
      if (!restart(item, 'stuck')) store.progress(item.id, item.run.id, 'blocked', { result: { status: 'stuck' } });
      stopRun(item.run.id);
    }
  }
  async function tick() {
    const x = record();
    if (!x || x.cancelled) return;
    if (active() || items().some(i => i.status === 'running')) checkStuck();
    if (active()) { void pump(); return; }
    if (!pending() || now() < (x.summary?.nextAt || 0)) return;
    x.summary = { attempts: (x.summary?.attempts || 0) + 1, nextAt: now() + SUMMARY_RETRY };
    save();
    const sent = await report(x).catch(() => false);
    if (record() !== x) return;
    if (sent) x.summary = { ...x.summary, sent: true, at: now() };
    save();
  }
  // Every finished run of the shift: which account paid for it, its pictures, and the results the orchestrator delegated itself.
  function finished(meta, { account = null, cwd = null, pictures = [], project, title = '', ok = false, stopped = false } = {}) {
    const x = record();
    if (!x || x.cancelled || !meta?.shift || meta.shift !== x.id || x.summary?.sent) return;
    if (account) x.runs[account] = (x.runs[account] || 0) + 1;
    // A broken login or CLI fails every task at once: pause, longer each time, instead of going through the whole backlog.
    if (meta.backlogRun && ok) delete x.failRow;
    else if (meta.backlogRun && !stopped && now() >= (x.pauseUntil || 0)) {
      x.failRow = (x.failRow || 0) + 1;
      if (x.failRow >= FAIL_ROW) x.pauseUntil = now() + Math.min(FAIL_PAUSE * 2 ** (x.failRow - FAIL_ROW), FAIL_PAUSE_MAX);
    }
    if (!meta.backlogRun && meta.from === 'orchestrator') x.other = [...(x.other || []), { project, title: title.slice(0, 120), ok }].slice(-30);
    for (const file of dir && cwd ? pictures : []) {
      if (x.pictures.length >= PICTURES_MAX) break;
      const name = keepPicture(dir, x.id, cwd, file, x.pictures.length + 1);
      if (name) x.pictures.push({ name, project, title: title.slice(0, 120) });
    }
    save();
  }
  function view() {
    const x = record();
    const until = grant?.until?.() || 0;
    const both = grant?.reserve?.() ? { reserve: { account: grant.reserve(), until: until || null } } : {};
    if (!x || x.cancelled || !(active() || pending())) return { active: false, ...both };
    const rows = items();
    return { active: active(), id: x.id, startedAt: x.startedAt, until: x.until, floor: x.floor, max: max(), projects: x.projects, starts: x.starts, restarts: x.restarts || 0,
      running: rows.filter(i => i.status === 'running').length, done: rows.filter(i => i.status === 'done').length, ready: rows.filter(i => i.status === 'ready').length,
      blocked: rows.filter(i => i.status === 'blocked').length, working: load().working, ...(x.hold ? { hold: x.hold } : {}), ...both };
  }
  return { record, id, active, claiming, covers, holding, pending, start, stop, cancel, allowReserve, pump, tick, finished, restart, readings, view, moment, items,
    settled: async () => { while (pumping) await pumping; }, tz: () => policy().tz };
}
