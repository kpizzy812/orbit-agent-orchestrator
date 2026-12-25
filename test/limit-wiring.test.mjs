import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createAgentRegistry } from '../src/agents/agents.mjs';
import { detectLimit, holdEntry, limitStore, runLimitTick, waitingEntries } from '../src/bot/limit-queue.mjs';

process.env.ORBIT_LANG = 'en';
const src = readFileSync(new URL('../src/bot/bot.mjs', import.meta.url), 'utf8');
const MIN = 60_000;

test('the Claude stream parser keeps the rate_limit_event windows (and ignores subagent ones)', () => {
  const claude = createAgentRegistry().getExact('claude');
  const acc = { subagents: new Map(), streamed: '', finalText: '' };
  const info = { status: 'allowed', unifiedWindows: { five_hour: { utilization: 0.55, resetsAt: Math.floor(Date.UTC(2026, 11, 17, 17) / 1000), status: 'allowed' } } };
  claude.parseLine(JSON.stringify({ type: 'rate_limit_event', rate_limit_info: info, session_id: 's1' }), acc);
  assert.deepEqual(acc.rateLimit, info);
  claude.parseLine(JSON.stringify({ type: 'rate_limit_event', parent_tool_use_id: 'x', rate_limit_info: { status: 'rejected' } }), acc);
  assert.equal(acc.rateLimit.status, 'allowed');
  // the real failure: the result carries the limit text with is_error and the exit code is non-zero
  claude.parseLine(JSON.stringify({ type: 'result', is_error: true, result: "You've hit your 5-hour limit · resets 4:20pm (Europe/Berlin)", session_id: 's1' }), acc);
  assert.equal(acc.status, 'ERROR');
  const limit = detectLimit({ exitCode: 1, status: acc.status, text: acc.finalText, rateLimit: acc.rateLimit, now: Date.UTC(2026, 11, 17, 12) });
  assert.equal(limit.kind, 'five_hour');
  assert.equal(limit.until, Date.UTC(2026, 11, 17, 15, 20));
});

test('a long answer that merely mentions a limit is not a limit', () => {
  // the bot passes the text to detectLimit only when it is short (< 600 characters)
  assert.match(src, /text: shortText\.length < 600 \? shortText : ''/);
  assert.equal(detectLimit({ exitCode: 1, text: '', stderr: 'boom', now: 1 }), null);
});

test('bot wiring: gate, hold in place, no per-session forwarding, one summary, stop and queue behind a pause', () => {
  assert.match(src, /LIMIT_ON && agent\.id === 'claude' && limitParkable\(task\)/, 'new tasks wait instead of failing');
  assert.match(src, /claudePool\.limitFor\(\{ convId \}\)/);
  assert.match(src, /!wasSteered && !task\.orchestra\?\.superseded && !limitHold/, 'no orchestrator/memory result for a pause');
  assert.match(src, /const outcome = limitHold \|\| handover \? null/, 'a pause is not recorded as a failure');
  assert.match(src, /else if \(limitHold \|\| handover\) \{\s*\/\/ The owner gets one edited summary/, 'no per-session Telegram message');
  assert.match(src, /activeJobs\.has\(jobKey\) \|\| startingJobs\.has\(jobKey\) \|\| limitHeld\.has\(jobKey\)/, 'a paused queue is busy, new tasks queue behind it');
  assert.match(src, /limitHeld\.has\(jobKey\)\) \{ \/\/ an explicit stop also ends a pause/, '/stop releases a pause');
  assert.match(src, /limitContinuePrompt\(\)/, 'the resume text');
  assert.match(src, /quotaContinuation: true, quiet: true, preserveMainConv: true/, 'the resume checks the original route');
  assert.match(src, /if \(LIMIT_ON\) setInterval\(limitTick, 30000\)/);
  assert.match(src, /ENV\.LIMIT_AUTORESUME !== '0'/, 'opt-out switch');
  // the pause must not hold up a restart: only running jobs count for the drain
  const gate = src.slice(src.indexOf('// The subscription is known to be limited'), src.indexOf('const formatTag = (cid)'));
  assert.doesNotMatch(gate, /runningJobs\+\+/);
});

test('restart: a persisted queue is read back and the waves continue where they stopped', async () => {
  const state = {};
  const t0 = Date.UTC(2026, 11, 17, 12);
  for (let n = 1; n <= 6; n++) holdEntry(state, { id: n, jobKey: `j${n}`, chatId: 1, threadId: 0, projectKey: 'p', agentId: 'claude', prompt: 'x' }, { convId: `c${n}`, until: t0 + 60 * MIN, now: t0 });
  const ready = t0 + 62 * MIN;
  const resumed = [];
  const deps = (s) => ({ probe: async () => ({ ok: true }), resume: async (e) => { resumed.push(e.jobKey); return { ok: true }; }, save() {} });
  // the bot restarts between the waves: the first wave is on disk, the pause until the next one too
  const first = JSON.parse(JSON.stringify(state));
  await runLimitTick(first, deps(first), ready);
  assert.equal(resumed.length, 5);
  const afterRestart = JSON.parse(JSON.stringify(first));
  assert.equal(waitingEntries(afterRestart).length, 1);
  assert.ok(limitStore(afterRestart).nextWaveAt > ready, 'the 15-minute pause survived the restart');
  await runLimitTick(afterRestart, deps(afterRestart), ready + 5 * MIN);
  assert.equal(resumed.length, 5);
  await runLimitTick(afterRestart, deps(afterRestart), ready + 15 * MIN);
  assert.equal(resumed.length, 6);
});

// The glue block of bot.mjs, run with stand-ins for Telegram, the queue and the CLI.
async function glue(over = {}) {
  const { t } = await import('../src/i18n.mjs');
  const lq = await import('../src/bot/limit-queue.mjs');
  const from = src.indexOf('// ---- Subscription limit: paused sessions');
  const code = src.slice(from, src.indexOf('if (LIMIT_ON) setInterval(limitTick'));
  const log = { sent: [], edited: [], started: [], saved: 0, probes: 0 };
  const deps = {
    ENV: {}, QUOTA_TZ: 'Europe/Berlin', state: { jobs: {} }, startingJobs: new Set(), activeJobs: new Map(), drainingForRestart: false,
    persistJob: (key, task) => { if (task) deps.state.jobs[key] = { active: task, queued: [] }; else delete deps.state.jobs[key]; },
    saveStateNow() { log.saved++; }, saveState() { log.saved++; }, OWNER_ID: 7, DATA_DIR: '/tmp',
    tg: async (method, body) => { if (method === 'editMessageText') { log.edited.push(body.text); return { ok: true }; } return null; },
    tgSend: async (chat, thread, text) => { log.sent.push(text); return { message_id: 100 + log.sent.length }; },
    t, ...lq, registry: { getExact: () => ({ resolvedBin: '/bin/true' }) },
    claudePool: { get: () => null, clearExhausted() {}, disabled: () => false }, spawn: () => { throw new Error('no spawn in tests'); }, agentEnv: () => ({}),
    runNextTask: async (task) => { log.started.push(task.id); }, clearQuotaHold() {}, reseatHeldLeader() {}, remindPrimaryFree() {}, keptTick() {}, orchestra: { wakeSlot: () => true },
    ...over,
  };
  const names = Object.keys(deps);
  const api = Function(...names, `${code}\nreturn { holdForLimit, limitHeld, limitParkable, resumeLimited, limitTick, publishLimitSummary, LIMIT_ON, releaseLimitHold };`)(...Object.values(deps));
  return { api, deps, log };
}
const T = (n, extra = {}) => ({ id: n, jobKey: `k${n}`, chatId: 7, threadId: 0, projectKey: 'p', agentId: 'claude', workdir: '/w', prompt: 'x', displayTitle: `job ${n}`, ...extra });

test('glue: work waiting for a disabled account is dropped before the probe, the rest goes on', async () => {
  const dropped = [];
  const { api, deps, log } = await glue({
    claudePool: { get: () => null, clearExhausted() {}, disabled: id => id === 'off' },
    seatable: () => false, dropDisabledWork: async (task, account) => { dropped.push([task.id, account]); api.releaseLimitHold(task.jobKey); },
  });
  const until = Date.now() + 60 * MIN;
  api.holdForLimit(T(1), { convId: 'c1', until, limitKind: 'usage', source: 'event', sub: 'off', kind: 'task', label: 'p' });
  api.holdForLimit(T(2), { convId: 'c2', until, limitKind: 'usage', source: 'event', sub: 'on', kind: 'task', label: 'p' });
  await api.limitTick();
  assert.deepEqual(dropped, [[1, 'off']]);
  assert.deepEqual(Object.keys(deps.state.limitQueue.entries), ['k2']);
  assert.deepEqual(log.started, []);
});

test('glue: simultaneous pauses make ONE summary message, later changes edit it', async () => {
  const { api, deps, log } = await glue();
  const until = Date.now() + 60 * MIN;
  for (let n = 1; n <= 4; n++) api.holdForLimit(T(n), { convId: `c${n}`, until, limitKind: 'five_hour', source: 'text', sub: 'default', kind: 'resume', label: 'p' });
  await api.publishLimitSummary();
  assert.equal(log.sent.length, 1);
  assert.match(log.sent[0], /Claude limit \(5-hour\) until \d\d\.\d\d \d\d:\d\d UTC\+[12]: 4 tasks on pause/);
  assert.equal(api.limitHeld.size, 4);
  assert.equal(deps.state.jobs.k1.active.id, 1, 'the paused task stays persisted as the head of its queue');
  api.holdForLimit(T(5), { convId: 'c5', until, limitKind: 'five_hour', source: 'text', sub: 'default', kind: 'resume', label: 'p' });
  await api.publishLimitSummary();
  assert.equal(log.sent.length, 1);
  assert.match(log.edited.at(-1), /5 tasks on pause/);
});

import { EventEmitter } from 'node:events';
const fakeCli = (lines, code = 0) => () => {
  const child = new EventEmitter();
  child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = () => {};
  setImmediate(() => { child.stdout.emit('data', Buffer.from(lines.map(l => JSON.stringify(l)).join('\n') + '\n')); child.emit('close', code); });
  return child;
};
const okLines = [{ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', unifiedWindows: { five_hour: { utilization: 0.04, resetsAt: 9e9, status: 'allowed' } } } }, { type: 'result', is_error: false, result: 'ok' }];

test('glue: after the reset the probe passes, a wave of 5 starts the held tasks, the rest wait 15 minutes', async () => {
  const { api, deps, log } = await glue({ spawn: fakeCli(okLines) });
  const until = Date.now() - 5 * 60_000;
  for (let n = 1; n <= 7; n++) api.holdForLimit(T(n, n === 7 ? { orchestra: { leader: true } } : {}), { convId: `c${n}`, until, limitKind: 'five_hour', source: 'text', sub: 'default', kind: 'resume', label: 'p' });
  await api.limitTick();
  assert.equal(log.started.length, 5);
  assert.equal(log.started[0], 7, 'the orchestrator goes first');
  assert.equal(deps.limitStore(deps.state).usage.fiveHour.used, 0.04, 'usage comes from the probe');
  assert.match(log.edited.at(-1) || log.sent.at(-1), /2 tasks on pause|Already continued: 5/);
  await api.limitTick(); // inside the pause between waves
  assert.equal(log.started.length, 5);
});

test('glue: the probe still sees the limit: nothing starts, the new reset time is taken from the CLI', async () => {
  const resetsAt = Math.floor((Date.now() + 3 * 3600_000) / 1000);
  const limited = [{ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt, unifiedWindows: { five_hour: { utilization: 1, resetsAt, status: 'rejected' } } } },
    { type: 'result', is_error: true, result: "You've hit your 5-hour limit · resets 4:20pm (Europe/Berlin)" }];
  const { api, deps, log } = await glue({ spawn: fakeCli(limited, 1) });
  api.holdForLimit(T(1), { convId: 'c1', until: Date.now() - 5 * 60_000, limitKind: 'five_hour', source: 'text', sub: 'default', kind: 'resume', label: 'p' });
  await api.limitTick();
  assert.equal(log.started.length, 0);
  assert.equal(deps.limitStore(deps.state).entries.k1.until, resetsAt * 1000);
});

test('glue: a held task that no longer exists is dropped from the queue, a stale pointer is not resumed', async () => {
  const { api, deps, log } = await glue({ spawn: fakeCli(okLines) });
  api.holdForLimit(T(1), { convId: 'c1', until: Date.now() - 5 * 60_000, limitKind: 'five_hour', source: 'text', sub: 'default', kind: 'resume', label: 'p' });
  deps.state.jobs.k1 = { active: { id: 999 } };
  assert.deepEqual(await api.resumeLimited(deps.limitStore(deps.state).entries.k1), { gone: true });
  assert.equal(log.started.length, 0);
});

test('glue: worker results, timers and signals are paused too; calls, Siri, approved operations and loops are not', async () => {
  const { api } = await glue();
  assert.equal(api.limitParkable(T(1)), true);
  assert.equal(api.limitParkable(T(1, { orchestra: { leader: true } })), true);
  for (const m of [{ deliveryId: 'd' }, { workerNotice: true }]) assert.equal(api.limitParkable(T(1, { orchestra: m })), true, JSON.stringify(m));
  for (const m of [{ voice: true }, { shortcutId: 's' }, { callLane: true }, { meeting: 'm' }, { ownerApproval: { id: 1 } }, { deliveryId: 'd', ownerApproval: { id: 1 } }]) {
    assert.equal(api.limitParkable(T(1, { orchestra: m })), false, JSON.stringify(m));
  }
  assert.equal(api.limitParkable(T(1, { loopRun: true })), false);
});

test('a kept task takes its heavy slot back before it starts, or keeps waiting', async () => {
  const from = src.indexOf('async function keptTick()');
  const code = src.slice(from, src.indexOf('\n}\n', from) + 2);
  const started = [];
  let room = false;
  const task = { id: 1, jobKey: 'k1' };
  const deps = {
    claudePool: {}, usageLogins: {}, noteReserveSpent() {}, sortEntries: (list) => list, state: { loops: {} },
    waitingEntries: () => [{ jobKey: 'k1', source: 'floor' }], keptEntry: () => true, LIMIT_CFG: {}, LIMIT_DEFAULTS: { waveSize: 5 },
    limitHeld: new Map([['k1', task]]), activeJobs: new Map(), startingJobs: new Set(), reserveSpentUntil: () => 0, marginFor: () => null,
    orchestra: { wakeSlot: () => room }, releaseLimitHold() {}, scheduleLimitSummary() {}, runNextTask: async (t) => { started.push(t.id); },
  };
  const keptTick = Function(...Object.keys(deps), `${code}\nreturn keptTick;`)(...Object.values(deps));
  await keptTick();
  assert.deepEqual(started, []);
  room = true;
  await keptTick();
  assert.deepEqual(started, [1]);
});
