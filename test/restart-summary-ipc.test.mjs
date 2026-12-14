import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDrainLedger, formatRestartSummary } from '../src/bot/restart-summary.mjs';

// Isolated throw-away processes talk over real IPC, exactly like gateway workers. No gateway, no services.
const ok = (extra = {}) => JSON.stringify({ atDrain: 2, interrupted: 1, finished: 1, starting: 0, queued: 3, ...extra });
const SCRIPTS = {
  // report, then exit at once (the report may be delivered after 'exit')
  reportThenExit: `process.send({type:'drained',summary:${ok()}});process.exit(0);`,
  // the fixed worker pattern: exit only after the report is flushed to the channel
  flushThenExit: `process.send({type:'drained',summary:${ok()},pad:'x'.repeat(200000)},()=>process.exit(0));`,
  reportBig: `process.send({type:'drained',summary:{...${ok()}}});process.send({pad:'x'.repeat(300000)});process.exit(0);`,
  silentExit: `process.exit(0);`,
  crash: `process.kill(process.pid,'SIGKILL');`,
  partial: `process.send({type:'drainSummary',summary:{atDrain:1,interrupted:1}});process.exit(0);`,
  garbage: `process.send({type:'drained',summary:'oops'});process.send({type:'drained'});process.exit(0);`,
  duplicate: `const s=${ok()};process.send({type:'drainSummary',summary:{...s,interrupted:5}});process.send({type:'drained',summary:s});process.send({type:'drained',summary:s});process.send({type:'drainSummary',summary:{...s,interrupted:9}});process.exit(0);`,
  goodThenPartial: `process.send({type:'drained',summary:${ok()}});process.send({type:'drained',summary:{atDrain:'x'}});process.exit(0);`,
  empty: `process.send({type:'drained',summary:{atDrain:0,interrupted:0,finished:0,starting:0,queued:0}});process.exit(0);`,
  disconnectFirst: `process.send({type:'drained',summary:${ok()}},()=>{process.disconnect();setTimeout(()=>process.exit(0),50);});`,
  hang: `process.send({type:'ready'});setInterval(()=>{},1000);`,
};

function harness(t, { graceMs = 300 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ipc-ledger-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const children = [];
  t.after(() => children.forEach(c => c.exitCode === null && c.kill('SIGKILL')));
  let wake;
  const ledger = createDrainLedger({ graceMs, onSettled: () => wake?.() });
  ledger.startDraining();
  const written = new Set();
  const launch = (name) => {
    const file = join(dir, `${name}.mjs`);
    // Write each script once. Rewriting (truncate + write) while an earlier child is still
    // loading the same file lets it run an empty module and exit 0 without a report.
    if (!written.has(name)) { writeFileSync(file, SCRIPTS[name]); written.add(name); }
    const child = spawn(process.execPath, [file], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    child.stderr.resume();
    children.push(child);
    const rec = ledger.track(child);
    return { child, rec, exited: new Promise(r => child.once('exit', r)) };
  };
  const settled = async () => {
    const deadline = Date.now() + 5000;
    while (ledger.settling() > 0 || children.some(c => c.exitCode === null && c.signalCode === null)) {
      if (Date.now() > deadline) throw new Error('did not settle');
      await new Promise(r => { wake = r; setTimeout(r, 25); });
    }
    await new Promise(r => setTimeout(r, graceMs + 50)); // the grace timer must not add late entries
  };
  return { launch, ledger, settled };
}

test('a report sent right before exit is not lost to the exit/message race', async t => {
  const h = harness(t);
  for (let i = 0; i < 12; i++) { h.launch('reportThenExit'); h.launch('reportBig'); h.launch('flushThenExit'); }
  await h.settled();
  const agg = h.ledger.aggregate();
  assert.equal(agg.processes, 36);
  assert.equal(agg.reported, 36);
  assert.equal(agg.unknown, 0);
  assert.equal(agg.interrupted, 36);
});

test('silent exit, SIGKILL, partial and garbage reports are unknown, never successful or zero', async t => {
  const h = harness(t);
  for (const name of ['silentExit', 'crash', 'partial', 'garbage']) h.launch(name);
  await h.settled();
  const agg = h.ledger.aggregate();
  assert.equal(agg.processes, 4);
  assert.equal(agg.reported, 0);
  assert.equal(agg.unknown, 4);
  assert.equal(agg.lostConnection, 4);
  assert.equal(agg.interrupted + agg.finished, 0);
  assert.match(formatRestartSummary(agg), /outcome_unknown=4 \(connection_lost=4\)/);
});

test('duplicate and later bad messages never double count or erase a valid final report', async t => {
  const h = harness(t);
  h.launch('duplicate'); h.launch('goodThenPartial');
  await h.settled();
  const agg = h.ledger.aggregate();
  assert.equal(agg.processes, 2);
  assert.equal(agg.reported, 2);
  assert.equal(agg.interrupted, 2);   // final report wins over early snapshots, counted once per worker
  assert.equal(agg.finished, 2);
  assert.equal(agg.queued, 6);
});

test('mixed fleet: empty, busy, silent and crashed workers stay separately accounted', async t => {
  const h = harness(t);
  for (const name of ['empty', 'reportThenExit', 'silentExit', 'crash']) h.launch(name);
  await h.settled();
  const agg = h.ledger.aggregate();
  assert.deepEqual([agg.processes, agg.reported, agg.unknown], [4, 2, 2]);
  assert.equal(agg.atDrain, 2);
  assert.equal(agg.interrupted, 1);
  assert.match(formatRestartSummary(agg), /reported workers only/);
});

test('disconnect before exit and an IPC-dead worker are counted exactly once', async t => {
  const h = harness(t);
  h.launch('disconnectFirst');
  const dead = h.launch('hang');
  await new Promise(r => setTimeout(r, 150));
  dead.child.disconnect();           // connection lost while the process is still alive
  h.ledger.lost(dead.rec);           // gateway path for a disconnected worker
  dead.child.kill('SIGKILL');        // a later exit must not add a second entry
  await h.settled();
  const agg = h.ledger.aggregate();
  assert.equal(agg.processes, 2);
  assert.equal(agg.reported, 1);
  assert.equal(agg.unknown, 1);
});

test('outside a drain nothing is recorded; a worker that never exits is not settled as success', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ipc-ledger-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const idle = createDrainLedger({ graceMs: 50 });
  const file = join(dir, 'a.mjs'); writeFileSync(file, SCRIPTS.reportThenExit);
  const child = spawn(process.execPath, [file], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  child.stderr.resume();
  idle.track(child);
  await new Promise(r => child.once('exit', r));
  await new Promise(r => setTimeout(r, 200));
  assert.equal(idle.aggregate().processes, 0);

  const h = harness(t);
  const hung = h.launch('hang');
  await new Promise(r => setTimeout(r, 300));
  assert.equal(h.ledger.aggregate().processes, 0); // still running: no entry, so the gateway keeps waiting
  hung.child.kill('SIGKILL');
  await h.settled();
  assert.equal(h.ledger.aggregate().unknown, 1);
});
