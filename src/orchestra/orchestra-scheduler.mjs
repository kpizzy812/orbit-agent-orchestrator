import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { headTail } from './reports.mjs';

const MINUTE = 60_000;
const MAX_RECORDS = 100;
const MAX_ATTEMPTS = 10; // per owner in a rolling minute, including retries
const ticking = new Set();

function interval(value, name) {
  if (!Number.isInteger(value) || value < 1 || value > 525_600) {
    throw new RangeError(`${name} must be an integer from 1 to 525600`);
  }
  return value;
}

function label(value, name, limit) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit) {
    throw new TypeError(`${name} must be a non-empty string of at most ${limit} characters`);
  }
  return value;
}

function matches(rule, target) {
  return rule.target === undefined || rule.target === target;
}

function enqueue(rule, trigger, target, now) {
  rule.pending = { deliveryId: randomUUID(), trigger, target, retryAt: now, failures: 0 };
}

function collectDue(records, running, now) {
  let changed = false;
  for (const rule of records) {
    if (rule.pending || rule.nextAt > now) continue;
    if (!rule.event) {
      enqueue(rule, `timer: ${new Date(rule.nextAt).toISOString()}`, rule.target, now);
    } else if (rule.event === 'stalled') {
      const job = running.find(job => matches(rule, job.target) &&
        now - job.startedAt >= rule.minutes * MINUTE);
      if (job) {
        const elapsed = Math.floor((now - job.startedAt) / MINUTE);
        enqueue(rule, `stalled: ${job.target} (${elapsed} min)`, job.target, now);
      }
    }
    if (rule.pending) changed = true;
  }
  return changed;
}

export function createScheduler(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(realpathSync(dir), 'orchestra-scheduler.json');

  function load() {
    let raw;
    try {
      raw = readFileSync(file, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return { version: 1, records: [], attempts: [] };
      throw error;
    }
    const state = JSON.parse(raw);
    if (state?.version !== 1 || !Array.isArray(state.records) || !Array.isArray(state.attempts)) {
      throw new Error('Invalid scheduler state');
    }
    return state;
  }

  function save(state) {
    const tmp = `${file}.${randomUUID()}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(state), { mode: 0o600, flag: 'wx', flush: true });
      renameSync(tmp, file);
    } catch (error) {
      try { unlinkSync(tmp); } catch { /* preserve original error */ }
      throw error;
    }
  }

  function schedule({ minutes, reason, repeatMinutes, event, target }) {
    if (event !== undefined && !['completed', 'failed', 'stalled'].includes(event)) {
      throw new TypeError('Invalid event');
    }
    const rule = { id: randomUUID(), reason: label(reason, 'reason', 1000).trim(), createdAt: Date.now() };
    if (event) rule.event = event;
    if (target !== undefined) rule.target = label(target, 'target', 256);
    if (!event || event === 'stalled' || minutes !== undefined) rule.minutes = interval(minutes, 'minutes');
    if (repeatMinutes !== undefined) rule.repeatMinutes = interval(repeatMinutes, 'repeatMinutes');
    rule.nextAt = rule.createdAt + (event ? 0 : minutes * MINUTE);
    const state = load();
    if (state.records.length >= MAX_RECORDS) throw new RangeError('Scheduler limit reached');
    state.records.push(rule);
    save(state);
    return rule;
  }

  function cancel(id) {
    const state = load();
    const index = state.records.findIndex(rule => rule.id === id);
    if (index < 0) return false;
    state.records.splice(index, 1);
    save(state);
    return true;
  }

  function observe({ event, target, text = '' }) {
    if (event !== 'completed' && event !== 'failed') throw new TypeError('Invalid observation');
    if (target !== undefined) label(target, 'target', 256);
    if (typeof text !== 'string') throw new TypeError('Invalid text');
    const state = load();
    const now = Date.now();
    let count = 0;
    for (const rule of state.records) {
      if (rule.event !== event || !matches(rule, target) || rule.pending || rule.nextAt > now) continue;
      enqueue(rule, [event, target, headTail(text, 500)].filter(Boolean).join(': '), target, now);
      count++;
    }
    if (count) save(state);
    return count;
  }

  async function tick(running, deliver) {
    if (ticking.has(file)) return;
    if (typeof deliver !== 'function' || !Array.isArray(running)) throw new TypeError('Invalid tick');
    for (const { target, startedAt } of running) {
      label(target, 'target', 256);
      if (!Number.isSafeInteger(startedAt) || startedAt < 0) throw new TypeError('Invalid startedAt');
    }
    ticking.add(file);
    try {
      let state = load();
      const now = Date.now();
      // Persist even transient stalled events when the delivery quota is exhausted.
      if (collectDue(state.records, running, now)) save(state);
      const ready = state.records.filter(rule => rule.pending?.retryAt <= now)
        .sort((a, b) => a.pending.retryAt - b.pending.retryAt);
      for (const { id, pending } of ready.slice(0, MAX_ATTEMPTS)) {
        const current = state.records.find(rule => rule.id === id);
        if (!current) continue; // cancelled during another delivery
        const start = Date.now();
        state.attempts = state.attempts.filter(time => time > start - MINUTE);
        if (state.attempts.length >= MAX_ATTEMPTS) break;
        state.attempts.push(start);
        save(state); // reserve quota and deliveryId before any external side effect
        let failed = false;
        let deferUntil = 0;
        try {
          const { deliveryId, trigger, target } = pending;
          await deliver({ id, reason: current.reason, deliveryId, trigger, target });
        } catch (error) {
          failed = true;
          if (Number.isSafeInteger(error?.deferUntil)) deferUntil = error.deferUntil;
        }
        // Synchronous calls (including from another handle) can run across await.
        state = load();
        const rule = state.records.find(rule => rule.id === id);
        if (!rule) continue;
        if (failed && deferUntil > Date.now()) {
          rule.pending.retryAt = deferUntil; // deliberate deferral, not a failure: no backoff growth
          rule.pending.deferred = true;
        } else if (failed) {
          delete rule.pending.deferred;
          const delay = Math.min(60, 2 ** rule.pending.failures);
          rule.pending.failures++;
          rule.pending.retryAt = Date.now() + delay * MINUTE;
        } else if (rule.repeatMinutes) {
          delete rule.pending;
          rule.nextAt = Date.now() + rule.repeatMinutes * MINUTE;
        } else {
          state.records.splice(state.records.indexOf(rule), 1);
        }
        save(state);
      }
    } finally {
      ticking.delete(file);
    }
  }

  // Quota deferrals: the deadline comes from the current state, not from the moment of deferral.
  // heldUntil() -> 0 when the deferred event can be delivered now (quota reset, leader changed, success).
  // Ordinary failures (without pending.deferred) are not affected.
  function resumeDeferred(heldUntil) {
    const state = load();
    const now = Date.now();
    const until = heldUntil();
    let changed = 0;
    for (const rule of state.records) {
      const pending = rule.pending;
      if (!pending?.deferred) continue;
      const next = Number.isSafeInteger(until) && until > now ? until : now;
      if (pending.retryAt !== next) { pending.retryAt = next; changed++; }
      if (next === now) delete pending.deferred;
    }
    if (changed) save(state);
    return changed;
  }

  return { schedule, resumeDeferred, list: () => load().records, cancel, observe, tick };
}
