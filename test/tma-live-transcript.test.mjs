import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createLiveTranscript, mergeLive } from '../src/miniapp/live-transcript.mjs';
import { createAgentRegistry } from '../src/agents/agents.mjs';
import { createTmaServer } from '../src/miniapp/tma-server.mjs';

const clock = () => '2026-01-01T00:00:00.000Z';

test('the brief is in the live transcript from the start, before any conversation id exists', () => {
  const live = createLiveTranscript({ now: clock });
  live.start(7, { brief: 'Run the tests and report' });
  const hit = live.find({ jobId: 7 });
  assert.equal(hit.conv, null);
  assert.deepEqual(hit.entries, [{ role: 'user', text: 'Run the tests and report', ts: clock() }]);
  live.bind(7, 'conv-1');
  assert.equal(live.find({ conv: 'conv-1' }).jobId, 7);
  assert.equal(live.find({ conv: 'other' }), null);
});

test('block messages are separate entries, streamed deltas continue the last one, reasoning is its own role', () => {
  const live = createLiveTranscript({ now: clock });
  live.start(1, { brief: 'b' });
  live.assistant(1, '\nFirst message');
  live.thinking(1, '  Let me check the config  ');
  live.assistant(1, 'Second message');
  assert.deepEqual(live.find({ jobId: 1 }).entries.map((e) => [e.role, e.text]),
    [['user', 'b'], ['assistant', 'First message'], ['thinking', 'Let me check the config'], ['assistant', 'Second message']]);
  live.start(2, { brief: 'b' });
  for (const piece of ['Hel', 'lo ', 'there']) live.assistant(2, piece, { append: true });
  live.thinking(2, 'hmm');
  live.assistant(2, ' again', { append: true });
  assert.deepEqual(live.find({ jobId: 2 }).entries.map((e) => [e.role, e.text]),
    [['user', 'b'], ['assistant', 'Hello there'], ['thinking', 'hmm'], ['assistant', ' again']]);
});

test('empty text is ignored, unknown jobs are harmless, finish drops the turn', () => {
  const live = createLiveTranscript({ now: clock });
  live.assistant(9, 'x'); live.thinking(9, 'x'); live.bind(9, 'c');
  assert.equal(live.find({ jobId: 9 }), null);
  live.start(3, { brief: 'b', conv: 'c3' });
  live.assistant(3, '  \n '); live.thinking(3, '');
  assert.equal(live.find({ jobId: 3 }).entries.length, 1);
  live.finish(3);
  assert.equal(live.find({ jobId: 3 }), null);
  assert.equal(live.find({ conv: 'c3' }), null);
});

test('the overlay is bounded and keeps the brief', () => {
  const live = createLiveTranscript({ now: clock });
  live.start(1, { brief: 'brief' });
  for (let i = 0; i < 1000; i++) live.thinking(1, `t${i}`);
  const { entries } = live.find({ jobId: 1 });
  assert.ok(entries.length <= 400);
  assert.equal(entries[0].text, 'brief');
  assert.equal(entries.at(-1).text, 't999');
  live.thinking(1, 'x'.repeat(50_000));
  assert.equal(live.find({ jobId: 1 }).entries.at(-1).text.length, 8000);
});

test('merging: the logged brief is not shown twice, a new brief on a resumed chat is', () => {
  const live = createLiveTranscript({ now: clock });
  live.start(1, { brief: 'continue' });
  live.assistant(1, 'working on it');
  const view = live.find({ jobId: 1 });
  const old = [{ role: 'user', text: 'continue', ts: '' }, { role: 'assistant', text: 'done', ts: '' }];
  // the same words were an earlier turn: this turn's brief is not in the log yet, so it is shown
  assert.deepEqual(mergeLive(old, view).map((e) => e.text), ['continue', 'done', 'continue', 'working on it']);
  // once the brief is logged after the last answer, only the new messages are added
  const logged = [...old, { role: 'user', text: 'continue', ts: '' }];
  assert.deepEqual(mergeLive(logged, view).map((e) => e.text), ['continue', 'done', 'continue', 'working on it']);
  assert.equal(mergeLive(logged, null), logged);
  assert.deepEqual(mergeLive([], view).map((e) => e.role), ['user', 'assistant']);
});

test('the Claude parser hands reasoning blocks over, never subagent ones, and text still reaches the reply', () => {
  const claude = createAgentRegistry({}, path.resolve('.')).get('claude');
  const seen = [];
  const acc = { streamed: '', subagents: new Map(), onThinking: (text) => seen.push(text) };
  const line = (content, extra = {}) => JSON.stringify({ type: 'assistant', session_id: 's', message: { content }, ...extra });
  claude.parseLine(line([{ type: 'thinking', thinking: 'Check the diff first' }, { type: 'text', text: 'Looking' }]), acc);
  claude.parseLine(line([{ type: 'thinking', thinking: 'helper reasoning' }], { parent_tool_use_id: 'x' }), acc);
  assert.deepEqual(seen, ['Check the diff first']);
  assert.equal(acc.streamed, 'Looking');
});

test('agents that stream deltas are flagged, block-wise ones are not', () => {
  const registry = createAgentRegistry({}, path.resolve('.'));
  assert.equal(registry.get('agy').streamsDeltas, true);
  assert.equal(registry.get('gemini').streamsDeltas, true);
  assert.ok(!registry.get('claude').streamsDeltas);
  assert.ok(!registry.get('codex').streamsDeltas);
});

test('the transcript route passes the job id to the API', async () => {
  const TOKEN = '123:TEST';
  const p = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id: 7 }), query_id: 'q' });
  const check = [...p.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('\n');
  p.set('hash', createHmac('sha256', createHmac('sha256', 'WebAppData').update(TOKEN).digest()).update(check).digest('hex'));
  const calls = [];
  const server = createTmaServer({ botToken: TOKEN, ownerId: 7, webDir: path.resolve('src/miniapp/web'),
    api: { transcript: (...args) => { calls.push(args); return { entries: [] }; } } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    await fetch(`http://127.0.0.1:${server.address().port}/api/transcript?job=42&project=p&agent=claude`, { headers: { authorization: `tma ${p}` } });
    assert.deepEqual(calls, [[null, 'p', 'claude', '42']]);
  } finally { server.close(); }
});

test('the bot logs the brief at the start, feeds the overlay and drops it with the job', () => {
  const bot = readFileSync('src/bot/bot.mjs', 'utf8');
  assert.match(bot, /liveTranscript\.start\(jobId, \{ conv: convId, brief \}\)/);
  assert.match(bot, /onInit\(id\) \{[\s\S]{0,200}liveTranscript\.bind\(jobId, id\);\s*if \(showLive\) logBrief\(id\)/);
  assert.match(bot, /onThinking: \(text\) => liveTranscript\.thinking\(jobId, text\)/);
  assert.match(bot, /liveTranscript\.assistant\(jobId, acc\.streamed\.slice\(before\), \{ append: Boolean\(agent\.streamsDeltas\) \}\)/);
  assert.match(bot, /activeJobs\.delete\(jobKey\);\s*liveTranscript\.finish\(jobId\)/);
  // the final write no longer repeats the brief unconditionally
  assert.doesNotMatch(bot, /appendLocalTranscript\(DATA_DIR, acc\.convId, 'user', displayTitle \|\| prompt\)/);
  assert.match(bot, /transcript\(convId, projectKey, agentId, jobParam\)/);
});

test('the Mini App follows a session without a conversation id by its job and folds reasoning away', () => {
  const app = readFileSync('src/miniapp/web/app.js', 'utf8');
  assert.match(app, /job: s\.id\.startsWith\('new:'\) \? s\.id\.slice\(4\) : null/);
  assert.match(app, /\/api\/transcript\?job=\$\{encodeURIComponent\(c\.job\)\}/);
  assert.match(app, /if \(data\.convId\) \{ c\.conv = data\.convId; c\.job = null; \}/);
  assert.match(app, /createElement\('details'\)/);
  assert.match(app, /e\.role === 'thinking' \? thoughtNode/);
  assert.match(readFileSync('src/miniapp/web/locales/ru.js', 'utf8'), /'Reasoning': '[^']+'/);
});
