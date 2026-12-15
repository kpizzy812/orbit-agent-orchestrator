import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { aggregateRestart, formatRestartSummary, sanitizeSummary, workerDrainSummary } from '../src/bot/restart-summary.mjs';

test('empty worker: process counted, but no job was running or interrupted', () => {
  const summary = workerDrainSummary({});
  assert.deepEqual(summary, { atDrain: 0, interrupted: 0, finished: 0, starting: 0, queued: 0 });
  const text = formatRestartSummary(aggregateRestart([{ summary }]));
  assert.match(text, /worker_processes=1 reported=1 /);
  assert.match(text, /jobs_running_at_drain=0 finished_normally=0 interrupted=0/);
});

test('busy worker with several jobs separates finished, interrupted, starting and queued', () => {
  const [a, b, c] = [{}, {}, {}];
  const summary = workerDrainSummary({ atDrain: [a, b, c], activeNow: [b, c], starting: 1, queued: 4 });
  assert.deepEqual(summary, { atDrain: 3, interrupted: 2, finished: 1, starting: 1, queued: 4 });
});

test('process count is not the interrupted-job count', () => {
  const agg = aggregateRestart([
    { summary: workerDrainSummary({}) },
    { summary: workerDrainSummary({ atDrain: [1, 2], activeNow: [1, 2] }) },
    { summary: workerDrainSummary({ atDrain: [3], activeNow: [] }) },
  ]);
  assert.equal(agg.processes, 3);
  assert.equal(agg.interrupted, 2);
  assert.equal(agg.finished, 1);
});

test('lost connection or missing/malformed report is explicitly unknown, never zero', () => {
  const good = workerDrainSummary({ atDrain: [1], activeNow: [1] });
  const agg = aggregateRestart([{ summary: good }, { lost: true }, {}, { summary: { atDrain: -1, interrupted: 'x' } }, { summary: null, lost: true }]);
  assert.equal(agg.processes, 5);
  assert.equal(agg.reported, 1);
  assert.equal(agg.unknown, 4);
  assert.equal(agg.lostConnection, 2);
  const text = formatRestartSummary(agg);
  assert.match(text, /outcome_unknown=4 \(connection_lost=2\)/);
  assert.match(text, /reported workers only; unknown workers may have had more/);
  assert.equal(sanitizeSummary({ atDrain: 1, interrupted: 1, finished: 0, starting: 0, queued: 1e9 }), null);
});

test('summary carries no content, client ids, paths or secrets even from a hostile worker report', () => {
  const hostile = { atDrain: 1, interrupted: 1, finished: 0, starting: 0, queued: 0, prompt: 'SECRET', chatId: 777001, path: '/fixtures/x/secret', token: 'abc' };
  const text = formatRestartSummary(aggregateRestart([{ summary: hostile }]));
  assert.doesNotMatch(text, /SECRET|777001|\/home|abc|prompt|token/);
  assert.deepEqual(Object.keys(sanitizeSummary(hostile)).sort(), ['atDrain', 'finished', 'interrupted', 'queued', 'starting']);
  assert.equal(formatRestartSummary(aggregateRestart([])), 'Restart summary: no worker processes; no jobs were running');
});

test('bot drainReport uses real active, starting and queued state without changing stop behavior', () => {
  const source = readFileSync(new URL('../src/bot/bot.mjs', import.meta.url), 'utf8');
  const a = source.indexOf('let drainSnapshot'), b = source.indexOf('function maybeFinishDrain');
  assert.ok(a >= 0 && b > a);
  const j1 = { id: 1 }, j2 = { id: 2 };
  const env = { activeJobs: new Map([['k2', j2]]), startingJobs: new Set(['s']), queues: new Map([['k', [1, 2]], ['m', [3]]]), workerDrainSummary };
  const api = runInNewContext(`${source.slice(a, b)}; ({ drainReport, set: (v) => { drainSnapshot = v; } })`, env);
  api.set([j1, j2]);
  assert.deepEqual({ ...api.drainReport() }, { atDrain: 2, interrupted: 1, finished: 1, starting: 1, queued: 3 });
  // wiring: summary is only reported; the stop path itself is untouched
  assert.match(source, /process\.send\(\{ type: 'drainSummary', summary: drainReport\(\) \}\)/);
  assert.match(source, /type: 'drained', summary: drainReport\(\) \}, \(\) => process\.exit\(0\)\)/);
  const forced = source.slice(source.indexOf('async function forceFinishDrain'), source.indexOf('function startDrainForRestart'));
  assert.match(forced, /suspendForRestart\(\);\r?\n\}/);
});

test('gateway uses the ledger: tracks each worker, settles after exit+close, logs one aggregate line', () => {
  const g = readFileSync(new URL('../src/gateway/gateway.mjs', import.meta.url), 'utf8');
  assert.match(g, /worker\.ledger = ledger\.track\(child\)/);
  assert.match(g, /ledger\.lost\(worker\.ledger\)/);
  assert.match(g, /ledger\.settling\(\) === 0/);
  assert.match(g, /formatRestartSummary\(ledger\.aggregate\(\)\)/);
  assert.doesNotMatch(g, /active worker\(s\)/);
});
