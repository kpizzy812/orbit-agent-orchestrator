import test from 'node:test';
import assert from 'node:assert/strict';
import { backoffMs, classifyLimit, detectLimit, dropWaiting, forceNow, holdEntry, LIMIT_DEFAULTS, limitStore, limitSummary,
  priorityOf, recordUsage, rejectedReset, runLimitTick, summaryText, usageBlocks, usageLine, usageOf, waitingEntries } from '../src/bot/limit-queue.mjs';
import { parseResetAt } from '../src/bot/quota-pause.mjs';

process.env.ORBIT_LANG = 'en';
const MIN = 60_000;
const D = (y, mo, d, h = 0, mi = 0) => Date.UTC(y, mo - 1, d, h, mi);
const NOW = D(2026, 12, 17, 12, 0); // 13:00 Berlin
const task = (n, extra = {}) => ({ id: n, jobKey: `job${n}`, chatId: 1, threadId: 0, projectKey: `p${n}`, agentId: 'claude', workdir: `/w/${n}`, prompt: `SECRET prompt ${n}`, displayTitle: `title ${n}`, ...extra });
const hold = (state, n, extra = {}, now = NOW) => holdEntry(state, task(n, extra.task), { convId: `conv${n}`, until: now + 60 * MIN, project: `p${n}`, now, ...extra.info });

test('limit text: 5-hour limit with time and zone, am/pm', () => {
  const l = detectLimit({ exitCode: 1, text: "You've hit your 5-hour limit · resets 4:20pm (Europe/Berlin)", now: NOW });
  assert.equal(l.kind, 'five_hour');
  assert.equal(l.source, 'text');
  assert.equal(l.until, D(2026, 12, 17, 15, 20)); // 16:20 Berlin = 15:20Z in winter
  assert.equal(detectLimit({ exitCode: 1, text: "You've hit your limit · resets 12am (UTC)", now: NOW }).until, D(2026, 12, 18, 0, 0));
  assert.equal(detectLimit({ exitCode: 1, text: 'limit reached · resets at 3 PM (America/New_York)', now: NOW }).until, D(2026, 12, 17, 20, 0));
});

test('limit text: weekly, Opus, weekday and 24-hour forms', () => {
  const weekly = detectLimit({ exitCode: 1, text: "You've hit your weekly limit · resets Dec 21, 9am (Europe/Berlin)", now: NOW });
  assert.equal(weekly.kind, 'weekly');
  assert.equal(weekly.until, D(2026, 12, 21, 8, 0));
  // 2026-12-17 is a Thursday: "Mon" is the 21st
  assert.equal(parseResetAt('resets Mon 9am (Europe/Berlin)', NOW), D(2026, 12, 21, 8, 0));
  assert.equal(parseResetAt('resets Thursday 4pm (UTC)', NOW), D(2026, 12, 17, 16, 0));
  assert.equal(parseResetAt('resets Thu 11am (UTC)', NOW), D(2026, 12, 24, 11, 0)); // today's 11am has passed: next week
  assert.equal(parseResetAt('resets 16:20 (Europe/Berlin)', NOW), D(2026, 12, 17, 15, 20));
  assert.equal(parseResetAt('resets 5 (UTC)', NOW), null);
  assert.equal(parseResetAt('resets 25:00 (UTC)', NOW), null);
  const opus = detectLimit({ exitCode: 1, text: "You've hit your Opus limit · resets 6pm (UTC)", now: NOW });
  assert.equal(opus.kind, 'opus');
  assert.equal(classifyLimit('weekly limit'), 'weekly');
  assert.equal(classifyLimit('usage limit reached'), 'usage');
});

test('unreadable reset time falls back to 5 hours plus a margin; ordinary failures are not limits', () => {
  const l = detectLimit({ exitCode: 1, text: "You've hit your 5-hour limit", now: NOW });
  assert.equal(l.source, 'fallback');
  assert.equal(l.until, NOW + 5 * 60 * MIN + 10 * MIN);
  assert.equal(detectLimit({ exitCode: 1, text: "You've hit your 5-hour limit · resets 4:20pm", now: NOW }).source, 'fallback'); // no zone: not guessed
  assert.equal(detectLimit({ exitCode: 0, status: 'SUCCESS', text: "You've hit your limit", now: NOW }), null);
  assert.equal(detectLimit({ exitCode: 1, text: 'ENOENT: no such file', now: NOW }), null);
  // the CLI reports is_error through the stream status even when the exit code is lost
  assert.ok(detectLimit({ exitCode: null, status: 'ERROR', text: "You've hit your 5-hour limit · resets 4:20pm (Europe/Berlin)", now: NOW }));
});

test('a bare 429 / quota error without a reset time is retried soon, not after 5 hours', () => {
  const a = detectLimit({ exitCode: 1, stderr: 'API Error: 429 Too Many Requests', now: NOW });
  assert.equal(a.until, NOW + 10 * MIN);
  assert.equal(a.source, 'fallback');
  assert.equal(detectLimit({ exitCode: 1, stderr: 'RESOURCE_EXHAUSTED: quota exceeded', now: NOW }).until, NOW + 10 * MIN);
  assert.equal(detectLimit({ exitCode: 1, text: "You've reached your weekly limit", now: NOW }).until, NOW + 310 * MIN);
});

test('the CLI rate_limit_event gives an exact reset time and wins over the text', () => {
  const info = { status: 'rejected', resetsAt: Math.floor(D(2026, 12, 17, 17, 30) / 1000), rateLimitType: 'five_hour',
    unifiedWindows: { five_hour: { utilization: 1, resetsAt: Math.floor(D(2026, 12, 17, 17, 30) / 1000), status: 'rejected' },
      seven_day: { utilization: 0.7, resetsAt: Math.floor(D(2026, 12, 21) / 1000), status: 'allowed' } } };
  assert.equal(rejectedReset(info, NOW), D(2026, 12, 17, 17, 30));
  const l = detectLimit({ exitCode: 1, text: "You've hit your 5-hour limit · resets 4:20pm (Europe/Berlin)", rateLimit: info, now: NOW });
  assert.equal(l.source, 'event');
  assert.equal(l.until, D(2026, 12, 17, 17, 30));
  assert.equal(rejectedReset({ status: 'allowed', resetsAt: info.resetsAt }, NOW), null);
  assert.equal(rejectedReset({ status: 'rejected', resetsAt: 1 }, NOW), null); // already in the past
  assert.equal(rejectedReset(null, NOW), null);
});

test('usage windows: read from the event, block a wave on the last percents only', () => {
  const info = { unifiedWindows: { five_hour: { utilization: 0.93, resetsAt: Math.floor((NOW + 60 * MIN) / 1000), status: 'allowed' },
    seven_day: { utilization: 0.5, resetsAt: Math.floor(D(2026, 12, 21) / 1000), status: 'allowed' } } };
  const usage = usageOf(info, NOW);
  assert.equal(usage.fiveHour.used, 0.93);
  assert.equal(usageBlocks(usage, NOW).window, 'five_hour');
  assert.equal(usageBlocks(usage, NOW + 2 * 60 * MIN), null); // the window reset since that reading
  assert.equal(usageBlocks({ at: NOW, fiveHour: { used: 0.5, resetsAt: NOW + MIN }, week: { used: 0.99, resetsAt: NOW + 9e8 } }, NOW).window, 'week');
  assert.equal(usageBlocks(null, NOW), null);
  assert.equal(usageOf({ status: 'allowed' }, NOW), null);
  const state = {};
  recordUsage(state, info, NOW);
  assert.equal(state.limitQueue.usage.fiveHour.used, 0.93);
});

test('a partial Claude observation does not erase or refresh the other window', () => {
  const state = {};
  const resetsAt = (NOW + 4 * 60 * MIN) / 1000;
  recordUsage(state, { unifiedWindows: { seven_day: { utilization: 0.98, resetsAt } } }, NOW, 'work');
  const partial = { unifiedWindows: { five_hour: { utilization: 0.02, resetsAt } } };
  const usage = recordUsage(state, partial, NOW + 50 * MIN, 'work');
  assert.equal(usage.week.at, NOW);
  assert.match(usageLine(usage, NOW + 51 * MIN), /5 hours 2%, week 98%/);
  assert.match(usageLine(usage, NOW + 61 * MIN), /5 hours 2%, week reading stale/);
  assert.equal(usageBlocks(usage, NOW + 61 * MIN), null);
  assert.equal(recordUsage(state, partial, NOW + 51 * MIN, 'personal').week, null);
});

test('queue survives a restart (plain JSON) and keeps no prompt or secrets', () => {
  const state = {};
  const e = hold(state, 1, { task: { orchestra: { leader: true } } });
  const reloaded = JSON.parse(JSON.stringify(state));
  const [back] = waitingEntries(reloaded);
  assert.equal(back.convId, 'conv1');
  assert.equal(back.projectKey, 'p1');
  assert.equal(back.jobKey, 'job1');
  assert.equal(back.chatId, 1);
  assert.equal(back.title, 'title 1');
  assert.equal(back.priority, 0);
  assert.equal(back.readyAt, e.until + LIMIT_DEFAULTS.slackMs);
  assert.doesNotMatch(JSON.stringify(state), /SECRET|stderr/);
  assert.deepEqual(limitStore({ limitQueue: 'broken' }).entries, {});
});

test('one entry per queue address; a second limit bumps attempts instead of duplicating', () => {
  const state = {};
  hold(state, 1);
  const again = holdEntry(state, task(1), { convId: 'conv1', until: NOW + 120 * MIN, project: 'p1', now: NOW + 10 * MIN });
  assert.equal(waitingEntries(state).length, 1);
  assert.equal(again.attempts, 1);
});

test('priorities: orchestrator, then the owner\'s own tasks, then the rest', () => {
  assert.equal(priorityOf({ orchestra: { leader: true } }), 0);
  assert.equal(priorityOf({}), 1);
  assert.equal(priorityOf({ orchestra: { ownerDirected: true } }), 1);
  assert.equal(priorityOf({ orchestra: { from: 'orchestrator', automatic: true } }), 2);
});

const mkDeps = (over = {}) => {
  const calls = { probe: [], resume: [] };
  return { calls, save() {}, probe: async (e) => { calls.probe.push(e.agentId); return { ok: true, rateLimit: { unifiedWindows: { five_hour: { utilization: 0.05, resetsAt: 9e9, status: 'allowed' } } } }; },
    resume: async (e) => { calls.resume.push(e.jobKey); return { ok: true }; }, ...over };
};

test('waves: 5 at a time, owner and orchestrator first, 15-minute pause between waves', async () => {
  const state = {};
  for (let n = 1; n <= 7; n++) hold(state, n, { task: n === 7 ? { orchestra: { leader: true } } : n === 6 ? {} : { orchestra: { from: 'orchestrator' } } });
  const deps = mkDeps();
  const T0 = NOW + 61 * MIN + LIMIT_DEFAULTS.slackMs; // right after reset + slack
  assert.deepEqual((await runLimitTick(state, deps, NOW + 30 * MIN)).resumed, []); // too early: nothing, no probe
  assert.equal(deps.calls.probe.length, 0);
  const first = await runLimitTick(state, deps, T0);
  assert.deepEqual(first.resumed, ['job7', 'job6', 'job1', 'job2', 'job3']);
  assert.equal(deps.calls.probe.length, 1);
  assert.equal(waitingEntries(state).length, 2);
  // the pause: nothing before 15 minutes pass
  assert.deepEqual((await runLimitTick(state, deps, T0 + 14 * MIN)).resumed, []);
  const second = await runLimitTick(state, deps, T0 + 15 * MIN);
  assert.deepEqual(second.resumed, ['job4', 'job5']);
  assert.equal(waitingEntries(state).length, 0);
  assert.equal(limitStore(state).waves, 2);
});

test('probe still limited: backoff 2, 4, 8 minutes; a new reset time moves the queue', async () => {
  const state = {};
  hold(state, 1);
  let probes = 0;
  const deps = mkDeps({ probe: async () => { probes++; return { ok: false }; } });
  const T0 = NOW + 61 * MIN + LIMIT_DEFAULTS.slackMs;
  await runLimitTick(state, deps, T0);
  assert.equal(probes, 1);
  await runLimitTick(state, deps, T0 + MIN); // inside the 2-minute backoff
  assert.equal(probes, 1);
  await runLimitTick(state, deps, T0 + 2 * MIN);
  assert.equal(probes, 2);
  await runLimitTick(state, deps, T0 + 5 * MIN); // second failure backs off 4 minutes: next at +6
  assert.equal(probes, 2);
  await runLimitTick(state, deps, T0 + 6 * MIN);
  assert.equal(probes, 3);
  assert.equal(backoffMs(1), 2 * MIN);
  assert.equal(backoffMs(99), 30 * MIN);
  assert.equal(deps.calls.resume.length, 0);
  // a probe that reports a later reset postpones the entry
  const later = T0 + 3 * 60 * MIN;
  const s2 = {};
  hold(s2, 1);
  await runLimitTick(s2, mkDeps({ probe: async () => ({ ok: false, until: later }) }), T0);
  const [e] = waitingEntries(s2);
  assert.equal(e.until, later);
  assert.equal(e.readyAt, later + LIMIT_DEFAULTS.slackMs);
});

test('no wave on the last percents of the window; opens once the window resets', async () => {
  const state = {};
  hold(state, 1);
  const T0 = NOW + 61 * MIN + LIMIT_DEFAULTS.slackMs;
  const hot = { unifiedWindows: { five_hour: { utilization: 0.96, resetsAt: Math.floor((T0 + 60 * MIN) / 1000), status: 'allowed' } } };
  const deps = mkDeps({ probe: async () => ({ ok: true, rateLimit: hot }) });
  assert.deepEqual((await runLimitTick(state, deps, T0)).resumed, []);
  assert.equal(limitStore(state).deferred.window, 'five_hour');
  assert.match(summaryText(state, 'UTC', T0), /5-hour window is 96% full/);
  const calm = mkDeps();
  assert.deepEqual((await runLimitTick(state, calm, T0 + 15 * MIN)).resumed, ['job1']);
  assert.equal(limitStore(state).deferred, null);
});

test('refused resume is retried, then given up; a vanished task is dropped quietly', async () => {
  const state = {};
  hold(state, 1); hold(state, 2);
  const T0 = NOW + 61 * MIN + LIMIT_DEFAULTS.slackMs;
  const deps = mkDeps({ resume: async (e) => (e.jobKey === 'job1' ? { rejected: true } : { gone: true }) });
  await runLimitTick(state, deps, T0);
  assert.equal(state.limitQueue.entries.job2.status, 'gone');
  assert.equal(state.limitQueue.entries.job1.status, 'waiting');
  assert.equal(state.limitQueue.entries.job1.readyAt, T0 + 10 * MIN);
  await runLimitTick(state, deps, T0 + 15 * MIN);
  const last = await runLimitTick(state, deps, T0 + 30 * MIN);
  assert.equal(state.limitQueue.entries.job1.status, 'failed');
  assert.deepEqual(last.failed, ['job1']);
});

test('a throwing probe is treated as still limited, not as a crash', async () => {
  const state = {};
  hold(state, 1);
  const deps = mkDeps({ probe: async () => { throw new Error('spawn ENOENT'); } });
  const out = await runLimitTick(state, deps, NOW + 61 * MIN + LIMIT_DEFAULTS.slackMs);
  assert.deepEqual(out.resumed, []);
  assert.equal(waitingEntries(state).length, 1);
});

test('different accounts are probed separately and one open account does not release the other', async () => {
  const state = {};
  hold(state, 1, { info: { sub: 'work' } });
  hold(state, 2, { info: { sub: 'home' } });
  const seen = [];
  const deps = mkDeps({ probe: async (e) => { seen.push(e.sub); return { ok: e.sub === 'work' }; } });
  const out = await runLimitTick(state, deps, NOW + 61 * MIN + LIMIT_DEFAULTS.slackMs);
  assert.deepEqual(seen.sort(), ['home', 'work']);
  assert.deepEqual(out.resumed, ['job1']);
});

test('Claude usage does not hold Codex, Gemini, Antigravity, or another Claude subscription', async () => {
  const state = {};
  const now = NOW + 61 * MIN + LIMIT_DEFAULTS.slackMs;
  const rateLimit = { unifiedWindows: { seven_day: { utilization: 0.98, resetsAt: (now + 5 * 60 * MIN) / 1000 } } };
  recordUsage(state, rateLimit, now - MIN, 'work');
  hold(state, 1, { info: { sub: 'work' } });
  hold(state, 2, { info: { sub: 'personal' } });
  for (const [i, agentId] of ['codex', 'gemini', 'agy'].entries()) hold(state, i + 3, { task: { agentId } });
  const deps = mkDeps({ probe: async () => ({ ok: true }) });
  assert.deepEqual((await runLimitTick(state, deps, now)).resumed, ['job2', 'job3', 'job4', 'job5']);
  assert.equal(limitStore(state).deferred.window, 'week');
  assert.doesNotMatch(summaryText(state, 'UTC', now + 60 * MIN), /window is 98% full/);
});

test('summary: one compact line with time zone, count, and the usage; force and drop', () => {
  const state = {};
  for (let n = 1; n <= 3; n++) hold(state, n, { info: { until: D(2026, 12, 17, 15, 20), limitKind: 'five_hour' } });
  recordUsage(state, { unifiedWindows: { five_hour: { utilization: 1, resetsAt: 1, status: 'rejected' }, seven_day: { utilization: 0.68, resetsAt: 9e9, status: 'allowed' } } }, NOW);
  const text = summaryText(state, 'Europe/Berlin', NOW);
  assert.match(text, /Claude limit \(5-hour\) until 17\.12 16:20 UTC\+1: 3 tasks on pause/);
  assert.match(text, /Claude usage \(percent used\): 5 hours reading stale, week 68%/);
  assert.equal(text.split('\n')[0].includes('SECRET'), false);
  assert.equal(limitSummary(state, NOW).waiting, 3);
  assert.equal(forceNow(state, NOW), 3);
  assert.ok(waitingEntries(state).every(e => e.readyAt === NOW));
  assert.equal(dropWaiting(state).length, 3);
  assert.equal(waitingEntries(state).length, 0);
  assert.match(summaryText(state, 'UTC', NOW), /not active/);
});

test('after the wave the summary reports what was continued', async () => {
  const state = {};
  hold(state, 1); hold(state, 2);
  await runLimitTick(state, mkDeps(), NOW + 61 * MIN + LIMIT_DEFAULTS.slackMs);
  assert.equal(summaryText(state, 'UTC', NOW + 62 * MIN), '✅ The limit has reset: 2 paused tasks continued.');
});

test('summary names the agent that is actually limited', () => {
  const state = {};
  hold(state, 1, { task: { agentId: 'codex' } });
  const text = summaryText(state, 'UTC', NOW);
  assert.match(text, /Codex limit/);
  assert.doesNotMatch(text, /Claude/);
  hold(state, 2);
  assert.match(summaryText(state, 'UTC', NOW), /Codex\/Claude limit|Claude\/Codex limit/);
});

test('the raw CLI line is recognised only on its own', async () => {
  const { isLimitLine } = await import('../src/bot/limit-queue.mjs');
  assert.ok(isLimitLine("You've hit your 5-hour limit \u00b7 resets 2:30am (Europe/Berlin)"));
  assert.ok(isLimitLine('\nClaude AI usage limit reached|resets soon'));
  assert.equal(isLimitLine("The worker says: You've hit your 5-hour limit"), false);
  assert.equal(isLimitLine("You've hit your 5-hour limit \u00b7 resets 2:30am\nand here is what I did"), false);
});

test('calls and Siri: a short phrase, not the CLI line', async () => {
  const { limitNotice, limitRepeatable } = await import('../src/bot/limit-queue.mjs');
  for (const orchestra of [{ voice: true }, { shortcutId: 's' }, { callId: 'c', callLane: true }]) {
    assert.equal(limitRepeatable({ orchestra }), false);
    assert.equal(limitNotice({ orchestra }, { reset: '02:30' }), 'Claude is at its limit until 02:30. This request is not finished: send it again after that.');
  }
});

test('waiting for background commands: they may finish, a stuck one is stopped once, a repeated limit does not prolong the wait', async () => {
  const { createLimitWait } = await import('../src/bot/limit-queue.mjs');
  let at = 1000, running = 1;
  const stops = [];
  const wait = createLimitWait({ waitMs: 30 * 60_000, running: () => running, stop: n => stops.push(n), now: () => at });
  wait.start();
  at += 29 * 60_000; wait.check(); wait.start();
  assert.deepEqual(stops, []);
  at += 60_000; wait.check();
  assert.deepEqual(stops, [1]);
  wait.start(); running = 0; wait.check();
  at += 4 * 60_000; wait.check();
  assert.deepEqual(stops, [1], 'the CLI gets time to leave by itself');
  at += 60_000; wait.check();
  assert.deepEqual(stops, [1, 0]);
  wait.clear();
});

test('background commands that still use the CPU are left to finish, up to a ceiling; idle ones are not', async () => {
  const { createLimitWait } = await import('../src/bot/limit-queue.mjs');
  const MIN = 60_000;
  const run = (ticksPerMinute, minutes) => {
    let at = 1000, ticks = 0, stoppedAt = null;
    const wait = createLimitWait({ waitMs: 30 * MIN, maxMs: 240 * MIN, running: () => 1, cpu: () => ticks, now: () => at, stop: () => { stoppedAt ??= (at - 1000) / MIN; } });
    wait.start();
    for (let m = 1; m <= minutes; m++) { at += MIN; ticks += ticksPerMinute(m); wait.check(); }
    wait.clear();
    return stoppedAt;
  };
  assert.equal(run(() => 0, 60), 30, 'an idle server');
  assert.equal(run(() => 3000, 200), null, 'a render at half a core goes on');
  assert.equal(run(() => 3000, 260), 240, 'but not for ever');
  assert.equal(run(m => (m <= 90 ? 3000 : 0), 200), 95, 'and is stopped soon after it goes quiet');
  assert.equal(run(() => 20, 60), 30, 'a poll loop is not work');
});

test('floorUntil: the margin lasts until the reset of the window that has it', async () => {
  const { floorUntil } = await import('../src/bot/limit-queue.mjs');
  const now = 1_000_000_000_000, hour = 3_600_000;
  const usage = (five, week) => ({ at: now - 2 * hour, fiveHour: { used: five, resetsAt: now + hour }, week: { used: week, resetsAt: now + 50 * hour } });
  assert.equal(floorUntil(usage(0.5, 0.96), 3, now), 0);
  assert.equal(floorUntil(usage(0.97, 0.5), 3, now), now + hour);
  assert.equal(floorUntil(usage(0.99, 0.98), 3, now), now + 50 * hour);
  assert.equal(floorUntil(usage(0.99, 0.99), 0, now), 0);
  assert.equal(floorUntil(usage(0.99, 0.5), 3, now + 2 * hour), 0, 'the window has reset');
  assert.equal(floorUntil({ at: now - 2 * hour, week: { used: 0.99, resetsAt: null } }, 3, now), 0, 'an old reading without a reset proves nothing');
  assert.equal(floorUntil(null, 3, now), 0);
});
