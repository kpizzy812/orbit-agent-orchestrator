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
  assert.match(src, /const outcome = limitHold \? null/, 'a pause is not recorded as a failure');
  assert.match(src, /else if \(limitHold\) \{\s*\/\/ The owner gets one edited summary/, 'no per-session Telegram message');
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
