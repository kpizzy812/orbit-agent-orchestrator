// Exact restart summary: worker processes and running/finished/interrupted tasks.
// Numbers only: no content, client IDs, paths or secrets. An unknown outcome is explicitly unknown.
const FIELDS = ['atDrain', 'interrupted', 'finished', 'starting', 'queued'];
const count = (value) => Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000;

// Snapshot inside a worker. activeNow: tasks alive at report time; atDrain: those present when the drain began.
export function workerDrainSummary({ atDrain = [], activeNow = [], starting = 0, queued = 0 } = {}) {
  const before = new Set(atDrain);
  const now = new Set(activeNow);
  const finished = [...before].filter((job) => !now.has(job)).length;
  const interrupted = [...now].length;
  return { atDrain: before.size, interrupted, finished, starting: Math.max(0, starting | 0), queued: Math.max(0, queued | 0) };
}

// The gateway does not trust worker fields: any invalid value makes the report "not received".
export function sanitizeSummary(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const out = {};
  for (const key of FIELDS) {
    if (!count(raw[key])) return null;
    out[key] = raw[key];
  }
  return out;
}

// entries: [{ summary?, lost? }]. lost: the link was lost before the report; without a summary the outcome is unknown.
export function aggregateRestart(entries) {
  const agg = { processes: entries.length, reported: 0, unknown: 0, lostConnection: 0,
    atDrain: 0, interrupted: 0, finished: 0, starting: 0, queued: 0 };
  for (const entry of entries) {
    const summary = sanitizeSummary(entry?.summary);
    if (!summary) {
      agg.unknown++;
      if (entry?.lost) agg.lostConnection++;
      continue;
    }
    agg.reported++;
    for (const key of FIELDS) agg[key] += summary[key];
  }
  return agg;
}

export function formatRestartSummary(agg) {
  if (!agg.processes) return 'Restart summary: no worker processes; no jobs were running';
  const parts = [`worker_processes=${agg.processes}`, `reported=${agg.reported}`];
  if (agg.unknown) parts.push(`outcome_unknown=${agg.unknown}${agg.lostConnection ? ` (connection_lost=${agg.lostConnection})` : ''}`);
  const total = agg.unknown ? ' (reported workers only; unknown workers may have had more)' : '';
  parts.push(`jobs_running_at_drain=${agg.atDrain}`, `finished_normally=${agg.finished}`,
    `interrupted=${agg.interrupted}`, `starting_kept=${agg.starting}`, `queued_kept=${agg.queued}`);
  return `Restart summary: ${parts.join(' ')}${total}`;
}

// Outcome journal for the gateway. An entry closes when the process has exited AND the IPC channel is closed
// (Node may emit 'exit' before the last messages), or on a short timer after exit.
// An outcome without a valid report stays unknown; a vanished process is never counted as successful.
export function createDrainLedger({ graceMs = 500, onSettled = () => {}, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  const entries = [];
  let draining = false;
  let settling = 0;
  function finish(rec) {
    if (rec.done) return;
    rec.done = true;
    clearTimer(rec.timer);
    if (rec.settling) settling--;
    if (draining) entries.push({ summary: rec.summary, lost: !rec.summary });
    onSettled();
  }
  function track(child) {
    const rec = { done: false, summary: undefined, final: false, exited: false, disconnected: child.connected === false, settling: false, timer: null };
    const maybe = () => { if (rec.exited && rec.disconnected) finish(rec); };
    child.on('message', (message) => {
      if (rec.done || (message?.type !== 'drained' && message?.type !== 'drainSummary')) return;
      const summary = sanitizeSummary(message.summary);
      if (!summary) return; // partial or malformed: keeps any earlier valid report, never invents one
      if (message.type === 'drained') { rec.summary = summary; rec.final = true; }
      else if (!rec.final && !rec.summary) rec.summary = summary; // duplicates never add up
    });
    child.on('disconnect', () => { rec.disconnected = true; maybe(); });
    child.on('exit', () => {
      rec.exited = true;
      if (rec.done) return;
      rec.settling = true;
      settling++;
      rec.timer = setTimer(() => finish(rec), graceMs);
      rec.timer?.unref?.();
      maybe();
    });
    return rec;
  }
  return {
    track,
    // IPC already dead before drain could be requested: outcome is unknown, counted once.
    lost(rec) {
      if (rec.done) return;
      rec.summary = undefined;
      finish(rec);
    },
    startDraining() { draining = true; },
    settling: () => settling,
    aggregate: () => aggregateRestart(entries),
  };
}
