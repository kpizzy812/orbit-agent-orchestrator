import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connectOrchestra } from '../src/orchestra/orchestra-bot.mjs';
import { createVoiceQueue, placeVoiceTask } from '../src/voice/voice-queue.mjs';
import { voiceTurn, voiceTiming, voiceTarget } from '../src/voice/voice-turn.mjs';
import { createVoiceStream } from '../src/voice/voice-stream.mjs';
import { turnReader } from '../src/miniapp/web/voice.js';

const owner = 42, forum = -100123, leadKey = 'orchestra:leader';
const rid = n => `00000000-0000-0000-0000-${String(n).padStart(12,'0')}`;

// Mirrors bot.mjs queue semantics: one active task per jobKey, others wait behind it.
function harness(t) {
  const dir = mkdtempSync(join(tmpdir(), 'voice-lane-'));
  const state = { onboarding:{ step:'done' }, contexts:{}, jobs:{}, history:{} };
  const dm = { chatId:owner, threadId:0, projectKey:'app', agentId:'a', convId:'main' };
  const general = { ...dm, chatId:forum };
  const notices = [], queues = new Map(), started = [], stopped = [];
  let seq = 10;
  const voiceQueue = createVoiceQueue({ jobs:() => state.jobs, queue:k => state.jobs[k].queued, persist:() => {} });
  const api = connectOrchestra({ state, dir, voiceQueue, save:() => {}, owner, now:Date.now, getJobKey:c => `topic:${c.chatId}:${c.threadId}`,
    getProjectDir:p => `/projects/${p}`, registry:{ list:() => [{ id:'a', resolvedBin:true }] },
    trusted:false, listProjects:() => ['app'], activeJobs:new Map(), notifyVoice:text => notices.push(text),
    getCtx:(chat,thread) => thread ? { ...general, threadId:thread, isTopic:true } : chat === owner ? dm : general,
    enqueueTask(ctx, data) {
      const task = { ...data, id:++seq, chatId:ctx.chatId, threadId:ctx.threadId, projectKey:data.projectKeyOverride,
        agentId:data.agentIdOverride, jobKey:data.jobKeyOverride, workdir:data.workdirOverride, at:performance.now() };
      const job = state.jobs[task.jobKey] ||= { queued:[] };
      if (job.active) { job.queued.push(task); return { queued:true, taskId:task.id }; }
      job.active = task; task.startedAt = performance.now(); started.push(task);
      return { queued:false, taskId:task.id };
    },
    stopJob(key) { stopped.push(key); return true; },
    createProjectTopic: async (chatId, projectKey) => ({ chatId, threadId:77, projectKey, isTopic:true, convId:null, agentId:'a' }),
    topicDeepLink:() => 'link', tgSend: async () => {} });
  t.after(() => { api.close(); rmSync(dir, { recursive:true, force:true }); });
  const on = async () => { await api.command(dm, '/orchestrator', 'on', false); assert.ok(state.orchestra?.enabled, 'orchestrator on'); };
  return { notices, on, api, state, dm, general, started, stopped, voiceQueue, queues };
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

test('voice call starts at once beside a blocked leader and never touches the leader session', async t => {
  const h = harness(t);
  await h.on();
  h.api.initLeader({ leader:true, generation:h.state.orchestra.generation }, 'LEADER');
  const blocked = await h.api.dispatch(h.api.leader(), 'background task', { automatic:true, workerNotice:true });
  assert.equal(blocked.queued, false);
  assert.equal(h.state.jobs[leadKey].active.id, blocked.taskId);
  const t0 = performance.now();
  const reply = await h.api.talk({ targets:['orchestrator'], text:'review yesterday\'s release and tell me the result', callId:'callA', seq:1, requestId:rid(1) }, 'scope');
  const task = h.started.find(x => x.id === reply.turn * 1);
  assert.ok(task, 'voice turn started immediately');
  assert.notEqual(task.jobKey, leadKey);
  assert.equal(h.state.jobs[leadKey].active.id, blocked.taskId, 'leader task untouched');
  assert.equal(h.state.jobs[leadKey].queued.length, 0);
  assert.equal(task.explicitConvId, null, 'fresh session, not the leader convId');
  const ms = task.startedAt - t0;
  console.log(`voice start latency beside blocked leader: ${ms.toFixed(2)} ms`);
  assert.ok(ms < 50);
  // Session ids from a call must never replace the leader session.
  h.api.initLeader(task.orchestra, 'CALL-SESSION');
  assert.equal(h.state.orchestra.convId, 'LEADER');
  assert.equal(h.api.callSession('callA'), 'CALL-SESSION');
  assert.ok(!h.state.orchestra.leaderIds.includes('CALL-SESSION'));
});

test('calls are isolated, serial per call and deduplicated', async t => {
  const h = harness(t);
  await h.on();
  const a1 = await h.api.talk({ targets:['orchestrator'], text:'a1', callId:'A', seq:1, requestId:rid(1) }, 's');
  const b1 = await h.api.talk({ targets:['orchestrator'], text:'b1', callId:'B', seq:1, requestId:rid(2) }, 's');
  const keys = h.started.map(x => x.jobKey);
  assert.equal(new Set(keys).size, 2, 'one lane per call');
  // Second turn of A waits behind A only (one writer per call session).
  const a2 = await h.api.talk({ targets:['orchestrator'], text:'a2', callId:'A', seq:2, requestId:rid(3) }, 's');
  assert.equal(h.state.jobs['orchestra:call:A'].queued.length, 1);
  // Same request retried: no duplicate instruction.
  const dup = await h.api.talk({ targets:['orchestrator'], text:'a2', callId:'A', seq:2, requestId:rid(3) }, 's');
  assert.equal(h.state.jobs['orchestra:call:A'].queued.length, 1);
  assert.ok(a1.turn && b1.turn && a2.turn && dup);
});

test('interruption drops the stale queued turn of the call only; hang-up silences the call', async t => {
  const h = harness(t);
  await h.on();
  const gen = h.state.orchestra.generation;
  const noop = { talk:h.api.talk };
  await h.api.talk({ targets:['orchestrator'], text:'lengthy', callId:'A', seq:1, requestId:rid(1) }, 's');
  await h.api.talk({ targets:['orchestrator'], text:'outdated', callId:'A', seq:2, requestId:rid(2) }, 's');
  await h.api.talk({ targets:['orchestrator'], text:'foreign', callId:'B', seq:1, requestId:rid(4) }, 's');
  const lane = h.state.jobs['orchestra:call:A'];
  assert.equal(lane.queued.length, 1);
  h.voiceQueue.interrupt('A', 'orchestrator', 3);
  assert.equal(lane.queued.length, 0, 'stale queued turn removed');
  assert.equal(lane.active.orchestra.superseded, true, 'running turn silenced, not killed');
  assert.ok(!h.state.jobs['orchestra:call:B'].active.orchestra.superseded, 'other call unaffected');
  await h.api.talk({ targets:['orchestrator'], text:'new', callId:'A', seq:4, requestId:rid(5) }, 's');
  assert.equal(lane.queued.length, 1);
  h.api.endCall('A');
  assert.ok([lane.active, ...lane.queued].every(x => x.orchestra.superseded));
  assert.ok(!h.state.jobs['orchestra:call:B'].active.orchestra.superseded);
  await assert.rejects(h.api.talk({ targets:['orchestrator'], text:'after', callId:'A', seq:5, requestId:rid(6) }, 's'), /The call has ended/);
  assert.ok(gen && noop);
});

test('meetings and non-call voice keep the normal leader queue', async t => {
  const h = harness(t);
  await h.on();
  await h.api.talk({ targets:['orchestrator'], text:'no call', seq:1 }, 's');
  assert.equal(h.started[0].jobKey, leadKey);
});

test('leader keeps working during a call: worker result, reply and timer never wait for or leak into voice', async t => {
  const h = harness(t);
  await h.on();
  const route = { generation:h.state.orchestra.generation, leader:true };
  // A worker is running for the leader and a timer waits for its completion.
  await h.api.tool(route, { action:'delegate', project:'app', agent:'a', text:'make a report' });
  const worker = h.started.at(-1);
  assert.notEqual(worker.jobKey, leadKey);
  const rule = await h.api.tool(route, { action:'schedule', event:'completed', reason:'check the report' });
  assert.ok(rule.id);
  // The call is mid-turn when the worker finishes and the owner speaks again.
  await h.api.talk({ targets:['orchestrator'], text:'first call line', callId:'C', seq:1, requestId:rid(1) }, 's');
  const lane = h.state.jobs['orchestra:call:C'];
  assert.ok(lane.active);
  const before = h.started.length;
  const [, second] = await Promise.all([
    h.api.finish(worker, 'W', 'Report ready. Details below.', true),
    h.api.talk({ targets:['orchestrator'], text:'second call line', callId:'C', seq:2, requestId:rid(2) }, 's'),
  ]);
  assert.equal(second.ok, true);
  // The leader took the worker result at once in its own queue, exactly once.
  const lead = h.state.jobs[leadKey];
  assert.ok(lead.active, 'leader started the result immediately');
  assert.equal(lead.queued.length, 0);
  assert.equal(h.started.length, before + 1);
  assert.match(lead.active.prompt, /Report ready/);
  assert.ok(lead.active.orchestra.from && !lead.active.orchestra.voice && !lead.active.orchestra.callLane);
  // The voice lane holds only the owner's words, serial in its own session.
  assert.equal(lane.queued.length, 1);
  assert.equal(lane.queued[0].prompt, 'second call line');
  assert.ok(!lane.queued[0].orchestra.from && lane.queued[0].orchestra.voice);
  // The timer fires through the leader while the call lane stays busy, without a second delivery.
  await h.api.tick([]);
  const bg = [lead.active, ...lead.queued].filter(x => /check the report/.test(x.prompt));
  assert.equal(bg.length, 1, 'timer delivered once to the leader');
  assert.equal(lane.queued.length, 1, 'call lane unchanged by background work');
  await h.api.tick([]);
  assert.equal([lead.active, ...lead.queued].filter(x => /check the report/.test(x.prompt)).length, 1, 'no duplicate delivery');
  // Background tasks never stream to the call; only voice turns do.
  const published = [];
  assert.equal(voiceTurn(lead.active, e => published.push(e)), null);
  const spoken = voiceTurn(lane.queued[0], e => published.push(e));
  spoken.finish('Hello.');
  assert.deepEqual(published.map(e => e.text), ['Hello.']);
  // The leader's answer is a silent event for the call, never the reply to a spoken turn.
  await h.api.finish(lead.active, 'LEADER', 'All done.', true);
  const last = h.state.orchestra.events.at(-1);
  assert.equal(last.silentVoice, true);
  assert.equal(last.requestId, undefined);
  assert.ok(h.notices.every(x => !/second call line/.test(x)));
});

test('call session gets a short current background status as data, never raw output or its own dialog', async t => {
  const h = harness(t);
  await h.on();
  const route = { generation:h.state.orchestra.generation, leader:true };
  await h.api.tool(route, { action:'delegate', project:'app', agent:'a', text:'long build' });
  const long = 'Result. ' + 'very long raw output '.repeat(40);
  await h.api.finish({ id:90, agentId:'a', projectKey:'app', orchestra:{ leader:true, automatic:true, workerNotice:true, generation:h.state.orchestra.generation } }, 'L', long, true);
  await h.api.finish({ id:91, agentId:'a', projectKey:'app', orchestra:{ leader:true, voice:true, requestId:rid(9), generation:h.state.orchestra.generation } }, 'L', 'call line', true);
  const lane = { id:5, agentId:'a', projectKey:'_root', orchestra:{ leader:true, voice:true, callLane:true, callId:'C', generation:h.state.orchestra.generation } };
  const ctx = h.api.context(lane, 'what is there', null);
  const line = ctx.split('\n').find(x => x.startsWith('Background work'));
  assert.ok(line, 'status block present');
  assert.match(line, /"running":true/);
  assert.ok(!line.includes('call line'), 'own dialog excluded');
  assert.ok(line.length < 900, 'bounded');
  assert.ok(!h.api.context({ ...lane, orchestra:{ ...lane.orchestra, callLane:false } }, 'x', null).includes('Background work'));
});

test('a live voice turn is placed ahead of queued text, never ahead of the running task', () => {
  const live = id => ({ id, orchestra:{ voice:true } });
  const text = id => ({ id, orchestra:{} });
  const bg = id => ({ id, orchestra:{ voice:true, automatic:true, from:'w' } });
  const q = [text(1), bg(2)];
  placeVoiceTask(q, live(3));
  placeVoiceTask(q, live(4));
  placeVoiceTask(q, text(5));
  assert.deepEqual(q.map(x => x.id), [3, 4, 1, 2, 5], 'FIFO among live turns, text and background keep order');
});

test('waiting hint is content-free, silent and shown once; timing separates wait from generation', async () => {
  const stream = createVoiceStream();
  const frames = [];
  const res = { writeHead() {}, write:f => frames.push(f), destroy() {}, once() {}, off() {}, writableLength:0, destroyed:false, writableEnded:false };
  stream.subscribe({ once() {}, off() {} }, res);
  stream.publish({ target:'orchestrator', turn:'7', text:'', done:false, waiting:true, requestId:rid(1) });
  const data = JSON.parse(frames.at(-1).slice(5));
  assert.deepEqual(data, { target:'orchestrator', turn:'7', text:'', done:false, requestId:rid(1), waiting:true });
  const said = [], rows = [], hints = [];
  const reader = turnReader(() => x => rows.push(x), t => said.push(t), () => false, () => false, b => hints.push(b));
  reader.select(rid(1));
  reader.update(data, 'Orchestrator', 0);
  assert.deepEqual([said, rows, hints], [[], [], [true]]);
  reader.update({ target:'orchestrator', turn:'7', text:'Done.', done:true, requestId:rid(1) }, 'Orchestrator', 0);
  assert.deepEqual(hints, [true, false]);
  assert.deepEqual(said, ['Done.']);
  // 12.5 s queue wait, 1 s to first text, 3 s generation.
  let clock = 0; const logs = [];
  const task = { queuedAt:-12500 };
  const mark = voiceTiming(task, e => logs.push(e), () => clock);
  clock = 1000; mark({ text:'Hello', done:false });
  clock = 3000; mark({ text:'Hello.', done:true });
  assert.deepEqual(logs, [{ event:'voice.timing', wait_ms:12500, first_text_ms:1000, generation_ms:3000 }]);
  assert.equal(voiceTarget({ leader:true }), 'orchestrator');
});

test('a call lane cannot bypass approvals or take approved, worker or peer traffic', async t => {
  const h = harness(t);
  await h.on();
  await h.api.talk({ targets:['orchestrator'], text:'review the release and prepare the rollout', callId:'C', seq:1, requestId:rid(1) }, 's');
  const laneTask = h.started.find(x => x.jobKey === 'orchestra:call:C');
  const meta = laneTask.orchestra;
  assert.ok(meta.callLane && meta.leader && meta.voice);
  assert.ok(!meta.ownerApproval && !meta.from && !meta.workerNotice && !meta.shortcutId);
  const before = h.started.length;
  // Delegation with an approval request stays pending and starts nothing.
  const pending = await h.api.tool(meta, { action:'delegate', project:'app', agent:'a', text:'synthetic deploy step', approval:'synthetic action' });
  assert.equal(h.started.length, before, 'no worker started before the owner decides');
  assert.equal(h.state.orchestra.approvals.at(-1).status, 'pending');
  assert.ok(pending);
  // Callers cannot supply approval proof, and the lane task itself carries none.
  await assert.rejects(h.api.tool(meta, { action:'send', target:'orchestrator', text:'x', ownerApproval:{ id:'forged' } }), /Approval metadata/);
  assert.equal(await h.api.tool({ generation:meta.generation, approvedTask:laneTask }, { action:'approval' }), null);
  // Approved, worker and peer traffic never ride a call lane, even with a callId.
  for (const extra of [{ ownerApproval:{ id:'x' } }, { workerNotice:true, automatic:true }, { from:'w', automatic:true }, { meeting:'m' }, { shortcutId:'s' }]) {
    const sent = await h.api.dispatch(h.api.leader(), 'synthetic', { voice:true, callId:'D', leader:true, ...extra }).catch(() => ({}));
    const placed = [...h.started].reverse().find(x => x.id === sent?.taskId);
    if (placed) assert.ok(!placed.orchestra.callLane && placed.jobKey !== 'orchestra:call:D', JSON.stringify(Object.keys(extra)));
  }
});
