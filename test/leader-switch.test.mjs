import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { connectOrchestra } from '../src/orchestra/orchestra-bot.mjs';
import { migrateLeaderQueue, switchLeaderJob } from '../src/orchestra/leader-switch.mjs';
import { createPrivacy, openPrivacy } from '../src/private/privacy.mjs';
import { createPrivateUi } from '../src/private/private-ui.mjs';
import { holdEntry, limitContinuePrompt, limitStore, runLimitTick, waitingEntries } from '../src/bot/limit-queue.mjs';
import { placeVoiceTask, ownerTurn } from '../src/voice/voice-queue.mjs';

process.env.ORBIT_LANG = 'en';

const owner = 42;
const leadKey = 'orchestra:leader';

function runtimeHarness(t, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leader-switch-'));
  const state = opts.state || { onboarding: { step: 'done' }, contexts: {}, jobs: {}, history: {} };
  const privacy = opts.privacy ? createPrivacy({ state }) : openPrivacy;
  const queues = new Map();
  const activeJobs = new Map();
  const startingJobs = new Set();
  const limitHeld = new Map();
  const started = [];
  const killed = [];
  const stopped = [];
  const summarySchedules = [];
  const sent = [];
  let seq = 100;
  let saveError = null;
  let saveCount = 0;
  let drainingForRestart = false;

  const dm = { chatId: owner, threadId: 0, projectKey: 'app', agentId: 'claude', convId: null };
  const getCtx = (chatId, threadId) => {
    if (!threadId) return dm;
    return state.contexts[`${chatId}:${threadId}`] || { chatId, threadId, isTopic: true, projectKey: 'app', agentId: 'claude', convId: null };
  };
  const getQueue = (key) => {
    if (!queues.has(key)) queues.set(key, []);
    return queues.get(key);
  };
  const persistJob = (key, active = state.jobs[key]?.active || null) => {
    const queued = queues.get(key) || [];
    if (active || queued.length) state.jobs[key] = { active, queued: [...queued] };
    else delete state.jobs[key];
  };
  const releaseLimitHold = (key) => {
    const had = limitHeld.delete(key);
    if (limitStore(state).entries[key]) delete limitStore(state).entries[key];
    return had;
  };
  const save = () => {
    if (saveError) throw saveError;
    saveCount++;
  };
  const startTask = (task) => {
    started.push(task);
    persistJob(task.jobKey, task);
  };
  const holdForLimit = (task, { convId = 'C-OLD', until = Date.now() + 3600_000, kind = 'resume', agentId = task.agentId } = {}) => {
    limitHeld.set(task.jobKey, task);
    startingJobs.delete(task.jobKey);
    persistJob(task.jobKey, task);
    holdEntry(state, { ...task, agentId }, { convId, until, limitKind: 'five_hour', source: 'event', sub: 'default', kind, project: 'app' });
  };
  const enqueueTask = async (ctx, data) => {
    const prepared = api.prepare(ctx, data);
    const key = prepared.jobKeyOverride || leadKey;
    const task = {
      ...prepared,
      id: ++seq,
      jobKey: key,
      chatId: ctx.chatId,
      threadId: ctx.threadId,
      projectKey: prepared.projectKeyOverride || ctx.projectKey,
      agentId: prepared.agentIdOverride || ctx.agentId,
      workdir: prepared.workdirOverride || `/projects/${prepared.projectKeyOverride || ctx.projectKey}`,
    };
    api.approvals.bind(task);
    if (activeJobs.has(key) || startingJobs.has(key) || limitHeld.has(key)) {
      const q = getQueue(key);
      if (ownerTurn(task)) task.queuedAt = Date.now();
      placeVoiceTask(q, task);
      persistJob(key);
      return { queued: true, taskId: task.id, limit: limitHeld.has(key) };
    }
    startTask(task);
    return { queued: false, taskId: task.id };
  };
  const stopJob = (key, clear = true) => {
    stopped.push([key, clear]);
    if (clear) queues.delete(key);
    const job = activeJobs.get(key);
    if (!job && clear && limitHeld.has(key)) {
      releaseLimitHold(key);
      persistJob(key, null);
      return true;
    }
    if (!job) return false;
    job.stopped = true;
    persistJob(key, null);
    killed.push(job);
    return true;
  };
  const handoffLeader = (handoff) => switchLeaderJob({
    ...handoff,
    privacy,
    state,
    queues,
    activeJobs,
    startingJobs,
    limitHeld,
    drainingForRestart,
    save,
    releaseLimitHold,
    scheduleLimitSummary: (ms) => summarySchedules.push(ms),
    stopActiveJob: (job) => killed.push(job),
    startTask,
  });
  // Mirrors bot.mjs's runTaskBody completion drain when a running or stopped task exits.
  const finishActive = (key = leadKey) => {
    const job = activeJobs.get(key);
    activeJobs.delete(key);
    const next = getQueue(key).shift() || null;
    persistJob(key, next);
    if (next) startTask(next);
    return { exited: job, next };
  };

  const api = connectOrchestra({
    state, dir, owner, save, getCtx, privacy,
    getJobKey: c => `topic:${c.chatId}:${c.threadId}`,
    getProjectDir: p => `/projects/${p}`,
    registry: { list: () => (opts.agents || ['claude', 'agy', 'codex', 'vast']).map(id => ({ id, resolvedBin: `/bin/${id}` })) },
    trusted: true,
    listProjects: () => opts.projects || ['app', 'secret'],
    activeJobs,
    enqueueTask,
    stopJob,
    handoffLeader,
    createProjectTopic: async (chatId, projectKey, title, o) => {
      const threadId = ++seq;
      const c = { chatId, threadId, isTopic: true, projectKey, title, agentId: o.agentId, convId: null };
      state.contexts[`${chatId}:${threadId}`] = c;
      return c;
    },
    topicDeepLink: (chat, id) => `https://t.me/c/${String(chat).slice(4)}/${id}`,
    tgSend: async (chatId, threadId, text, extra) => { sent.push({ chatId, threadId, text, ...extra }); return { message_id: ++seq }; },
  });
  t.after(() => { api.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return {
    api, state, s: state.orchestra, privacy, dm, queues, activeJobs, startingJobs, limitHeld,
    started, killed, stopped, summarySchedules, sent, getQueue, persistJob, holdForLimit,
    enqueueTask, finishActive,
    setSaveError: (err) => { saveError = err; },
    setDraining: (v) => { drainingForRestart = v; },
    saveCount: () => saveCount,
  };
}

test('background turn on limit + two incoming messages + provider switch + old limit lifts: order preserved, no duplicates, old turn not repeated', async (t) => {
  const h = runtimeHarness(t);
  h.api.configure({ chatId: owner, threadId: 0, agent: 'claude' });
  const oldGen = h.s.generation;
  h.api.initLeader({ leader: true, generation: oldGen }, 'claude-conv-1');

  // 1. Background turn hit Claude's 5-hour limit and was parked as a continuation in limitHeld.
  const bgContinuation = {
    id: 50, jobKey: leadKey, chatId: owner, threadId: 0, projectKey: '_root', agentId: 'claude',
    workdir: path.posix.join('/projects', '_root'), prompt: limitContinuePrompt(), displayTitle: 'Continue after the limit reset',
    explicitConvId: 'claude-conv-1', quotaContinuation: true, quiet: true, preserveMainConv: true,
    jobKeyOverride: leadKey, projectKeyOverride: '_root', agentIdOverride: 'claude', workdirOverride: path.posix.join('/projects', '_root'),
    orchestra: { generation: oldGen, leader: true, target: 'orchestrator', automatic: true, from: 'worker-bg' },
  };
  const t0 = Date.now();
  h.holdForLimit(bgContinuation, { convId: 'claude-conv-1', until: t0 + 3600_000, kind: 'resume' });
  assert.equal(h.limitHeld.has(leadKey), true);
  assert.equal(waitingEntries(h.state).length, 1);

  // 2. Two incoming messages arrive while the leader is held on Claude's limit.
  const r1 = await h.api.dispatch(h.api.leader(), 'Incoming worker report 1', { automatic: true, from: 'w1', noForward: true });
  const r2 = await h.api.dispatch(h.api.leader(), 'Incoming worker report 2', { automatic: true, from: 'w2', noForward: true });
  assert.equal(r1.queued, true);
  assert.equal(r2.queued, true);
  assert.equal(h.getQueue(leadKey).length, 2);
  assert.equal(h.started.length, 0);

  // 3. Owner manually switches the orchestrator provider from claude to agy.
  h.api.configure({ chatId: owner, threadId: 0, agent: 'agy' });
  const newGen = h.s.generation;
  assert.notEqual(newGen, oldGen);
  assert.equal(h.s.agent, 'agy');
  assert.equal(h.s.convId, null);

  // Old limit hold is released immediately; old background continuation is NOT started.
  assert.equal(h.limitHeld.has(leadKey), false);
  assert.equal(limitStore(h.state).entries[leadKey], undefined);
  assert.equal(waitingEntries(h.state).length, 0);
  assert.equal(h.summarySchedules.length, 1);

  // First incoming message starts immediately on agy; second stays queued behind it in order.
  assert.equal(h.started.length, 1);
  assert.equal(h.started[0].prompt, 'Incoming worker report 1');
  assert.equal(h.started[0].agentId, 'agy');
  assert.equal(h.started[0].agentIdOverride, 'agy');
  assert.equal(h.started[0].explicitConvId, null);
  assert.equal(h.started[0].orchestra.generation, newGen);
  assert.equal(h.started[0].orchestra.automatic, true);
  assert.equal(h.started[0].orchestra.from, 'w1');
  assert.equal(h.getQueue(leadKey).length, 1);
  assert.equal(h.getQueue(leadKey)[0].prompt, 'Incoming worker report 2');
  assert.equal(h.getQueue(leadKey)[0].agentId, 'agy');
  assert.equal(h.getQueue(leadKey)[0].orchestra.generation, newGen);

  // Complete first -> second runs in order on agy, then queue is empty.
  h.finishActive(leadKey);
  assert.equal(h.started.length, 2);
  assert.equal(h.started[1].prompt, 'Incoming worker report 2');
  assert.equal(h.started[1].agentId, 'agy');
  assert.equal(h.started[1].orchestra.generation, newGen);
  h.finishActive(leadKey);
  assert.equal(h.state.jobs[leadKey], undefined);

  // 4. Old Claude limit lifts later and limitTick runs: nothing replays or duplicates.
  const resumed = [];
  const tickOut = await runLimitTick(h.state, {
    probe: async () => ({ ok: true }),
    resume: async (e) => { resumed.push(e); return { ok: true }; },
    save() {},
  }, t0 + 3 * 3600_000);
  assert.deepEqual(tickOut.resumed, []);
  assert.deepEqual(resumed, []);
  assert.deepEqual(h.started.map(x => x.prompt), ['Incoming worker report 1', 'Incoming worker report 2']);
});

test('a worker result paused halfway by the limit goes to the new leader once, a paused timer or approval does not', async (t) => {
  for (const [extra, expected] of [[{ from: 'w1', deliveryId: 'd1' }, 1], [{ deliveryId: 't1' }, 0], [{ from: 'w1', deliveryId: 'd1', ownerApproval: { id: 'a' } }, 0]]) {
    const h = runtimeHarness(t);
    h.api.configure({ chatId: owner, threadId: 0, agent: 'claude' });
    h.holdForLimit({ id: 70, jobKey: leadKey, chatId: owner, threadId: 0, projectKey: '_root', agentId: 'claude', workdir: path.posix.join('/projects', '_root'), prompt: limitContinuePrompt(),
      originalPrompt: 'the bridge is built', explicitConvId: 'claude-conv-1', quotaContinuation: true, quiet: true,
      orchestra: { generation: h.s.generation, leader: true, target: 'orchestrator', automatic: true, ...extra } });
    h.api.configure({ chatId: owner, threadId: 0, agent: 'agy' });
    assert.equal(h.started.length, expected, JSON.stringify(extra));
    if (!expected) continue;
    assert.match(h.started[0].prompt, /Check what was already done[^]*the bridge is built$/);
    assert.equal(h.started[0].quotaContinuation, false);
    assert.equal(h.started[0].orchestra.automatic, true);
    assert.equal(h.started[0].orchestra.deliveryId, 'd1');
  }
});

test('a worker signal paused halfway by the limit is not lost when the leader changes', async (t) => {
  const h = runtimeHarness(t);
  h.api.configure({ chatId: owner, threadId: 0, agent: 'claude' });
  h.holdForLimit({ id: 72, jobKey: leadKey, chatId: owner, threadId: 0, projectKey: '_root', agentId: 'claude', workdir: path.posix.join('/projects', '_root'), prompt: limitContinuePrompt(),
    originalPrompt: 'the worker needs a lantern', explicitConvId: 'claude-conv-1', quotaContinuation: true, quiet: true,
    orchestra: { generation: h.s.generation, leader: true, target: 'orchestrator', automatic: true, from: 'w1', workerNotice: true } });
  h.api.configure({ chatId: owner, threadId: 0, agent: 'agy' });
  assert.equal(h.started.length, 1);
  assert.match(h.started[0].prompt, /needs a lantern$/);
});

test('a worker result that waits for the reset is not queued again under the same deliveryId', async (t) => {
  const h = runtimeHarness(t);
  h.api.configure({ chatId: owner, threadId: 0, agent: 'claude' });
  h.holdForLimit({ id: 71, jobKey: leadKey, chatId: owner, threadId: 0, projectKey: '_root', agentId: 'claude', workdir: path.posix.join('/projects', '_root'), prompt: limitContinuePrompt(), quotaContinuation: true,
    orchestra: { generation: h.s.generation, leader: true, target: 'orchestrator', automatic: true, from: 'w1', deliveryId: 'd1' } });
  const offer = id => h.api.dispatch(h.api.leader(), 'the bridge is built', { automatic: true, from: 'w1', deliveryId: id });
  assert.deepEqual(await offer('d1'), { queued: true });
  assert.equal(h.getQueue(leadKey).length, 0);
  await offer('d2');
  assert.equal(h.getQueue(leadKey).length, 1, 'another result does wait behind it');
});

test('unstarted pre-spawn limit hold (kind: task) and queued incoming messages are preserved in order', async (t) => {
  const h = runtimeHarness(t);
  h.api.configure({ chatId: owner, threadId: 0, agent: 'claude' });
  const oldGen = h.s.generation;

  const parked = {
    id: 60, jobKey: leadKey, chatId: owner, threadId: 0, projectKey: '_root', agentId: 'claude',
    workdir: path.posix.join('/projects', '_root'), prompt: 'First unstarted message', displayTitle: 'First unstarted message',
    explicitConvId: 'claude-conv-1', jobKeyOverride: leadKey, agentIdOverride: 'claude',
    orchestra: { generation: oldGen, leader: true, target: 'orchestrator', automatic: true, from: 'w0' },
  };
  h.holdForLimit(parked, { kind: 'task' });
  await h.api.dispatch(h.api.leader(), 'Second incoming', { automatic: true, from: 'w1' });

  h.api.configure({ chatId: owner, threadId: 0, agent: 'codex' });
  assert.equal(h.limitHeld.has(leadKey), false);
  assert.equal(h.started.length, 1);
  assert.equal(h.started[0].prompt, 'First unstarted message');
  assert.equal(h.started[0].agentId, 'codex');
  assert.equal(h.started[0].explicitConvId, null);
  h.finishActive(leadKey);
  assert.deepEqual(h.started.map(x => x.prompt), ['First unstarted message', 'Second incoming']);
  assert.ok(h.started.every(x => x.agentId === 'codex' && x.orchestra.generation === h.s.generation));
});

test('active running job + unstarted steerTask + queued messages + rapid double switch: active not repeated, queue ordered without duplicates', async (t) => {
  const h = runtimeHarness(t);
  h.api.configure({ chatId: owner, threadId: 0, agent: 'claude' });
  const gen1 = h.s.generation;

  const runningTask = {
    id: 70, jobKey: leadKey, chatId: owner, threadId: 0, projectKey: '_root', agentId: 'claude',
    prompt: 'already started turn', orchestra: { generation: gen1, leader: true, target: 'orchestrator' },
  };
  const steerTask = {
    id: 71, jobKey: leadKey, chatId: owner, threadId: 0, projectKey: '_root', agentId: 'claude',
    prompt: 'steered unstarted turn', orchestra: { generation: gen1, leader: true, target: 'orchestrator' },
  };
  const jobObj = { jobKey: leadKey, task: runningTask, stopped: false, steered: true, steerTask, child: { kill() {} } };
  h.activeJobs.set(leadKey, jobObj);
  h.persistJob(leadKey, runningTask);

  await h.api.dispatch(h.api.leader(), 'queued 1', { automatic: true, from: 'w1' });
  await h.api.dispatch(h.api.leader(), 'queued 2', { automatic: true, from: 'w2' });

  // Switch 1: claude -> codex while active job is still exiting.
  h.api.configure({ chatId: owner, threadId: 0, agent: 'codex' });
  assert.equal(jobObj.stopped, true);
  assert.equal(jobObj.steered, false);
  assert.equal(jobObj.steerTask, null);
  assert.equal(h.killed.length, 1);
  assert.equal(h.started.length, 0, 'must wait for active child to exit before starting migrated queue');
  assert.deepEqual(h.getQueue(leadKey).map(x => x.prompt), ['steered unstarted turn', 'queued 1', 'queued 2']);
  assert.equal(h.state.jobs[leadKey].active, null);

  // Rapid switch 2: codex -> agy before old claude child finishes exiting.
  h.api.configure({ chatId: owner, threadId: 0, agent: 'agy' });
  assert.equal(h.started.length, 0);
  assert.deepEqual(h.getQueue(leadKey).map(x => x.prompt), ['steered unstarted turn', 'queued 1', 'queued 2']);
  assert.ok(h.getQueue(leadKey).every(x => x.agentId === 'agy' && x.orchestra.generation === h.s.generation));

  // Old child exits -> drains migrated queue in exact order, never repeats runningTask.
  h.finishActive(leadKey);
  h.finishActive(leadKey);
  h.finishActive(leadKey);
  assert.deepEqual(h.started.map(x => x.prompt), ['steered unstarted turn', 'queued 1', 'queued 2']);
  assert.ok(h.started.every(x => x.agentId === 'agy' && x.orchestra.generation === h.s.generation));
});

test('failed switch (unavailable agent or throwing save) rolls back state, approvals, limit hold, and queue cleanly', async (t) => {
  const h = runtimeHarness(t);
  h.api.configure({ chatId: owner, threadId: 0, agent: 'claude' });
  const gen1 = h.s.generation;
  h.api.initLeader({ leader: true, generation: gen1 }, 'conv-keep');

  // Create a pending approval tied to gen1.
  const req = await h.api.tool({ leader: true, generation: gen1 }, {
    action: 'delegate', project: 'app', agent: 'claude', text: 'deploy release', approval: 'Deploy app',
  });
  assert.equal(req.status, 'pending');

  // Park a background continuation on limit and queue two incoming messages.
  const bg = {
    id: 80, jobKey: leadKey, chatId: owner, threadId: 0, projectKey: '_root', agentId: 'claude',
    prompt: limitContinuePrompt(), quotaContinuation: true,
    orchestra: { generation: gen1, leader: true, target: 'orchestrator', automatic: true },
  };
  h.holdForLimit(bg, { kind: 'resume' });
  await h.api.dispatch(h.api.leader(), 'keep msg 1', { automatic: true, from: 'w1' });
  await h.api.dispatch(h.api.leader(), 'keep msg 2', { automatic: true, from: 'w2' });

  // 1. Unavailable agent fails before mutating anything.
  assert.throws(() => h.api.configure({ chatId: owner, threadId: 0, agent: 'nonexistent' }), /unavailable/);
  assert.equal(h.s.agent, 'claude');
  assert.equal(h.s.generation, gen1);
  assert.equal(h.s.convId, 'conv-keep');
  assert.equal(h.s.approvals[0].status, 'pending');
  assert.equal(h.limitHeld.has(leadKey), true);
  assert.deepEqual(h.getQueue(leadKey).map(x => x.prompt), ['keep msg 1', 'keep msg 2']);

  // 2. Disk/save error during provider switch rolls back EVERYTHING atomically.
  h.setSaveError(new Error('ENOSPC'));
  assert.throws(() => h.api.configure({ chatId: owner, threadId: 0, agent: 'agy' }), /ENOSPC/);
  assert.equal(h.s.agent, 'claude');
  assert.equal(h.s.generation, gen1);
  assert.equal(h.s.convId, 'conv-keep');
  assert.equal(h.s.approvals[0].status, 'pending', 'approval status rolled back');
  assert.equal(h.limitHeld.get(leadKey), bg, 'limit hold restored');
  assert.ok(limitStore(h.state).entries[leadKey], 'limit entry restored');
  assert.equal(h.state.jobs[leadKey].active.id, bg.id);
  assert.deepEqual(h.getQueue(leadKey).map(x => [x.prompt, x.agentId, x.orchestra.generation]), [
    ['keep msg 1', 'claude', gen1],
    ['keep msg 2', 'claude', gen1],
  ]);
  assert.equal(h.started.length, 0);
  assert.equal(h.killed.length, 0);

  // 3. Once disk recovers, retrying the switch succeeds and preserves both messages in order.
  h.setSaveError(null);
  h.api.configure({ chatId: owner, threadId: 0, agent: 'agy' });
  assert.equal(h.s.agent, 'agy');
  assert.equal(h.s.approvals[0].status, 'cancelled', 'old approval expires on successful switch');
  assert.equal(h.limitHeld.has(leadKey), false);
  assert.equal(h.started[0].prompt, 'keep msg 1');
  h.finishActive(leadKey);
  assert.equal(h.started[1].prompt, 'keep msg 2');
});

test('recovery after restart preserves migrated messages in order without duplicates or old limit', async (t) => {
  const h = runtimeHarness(t);
  h.api.configure({ chatId: owner, threadId: 0, agent: 'claude' });
  const gen1 = h.s.generation;

  // Scenario A: switch while drainingForRestart (or active job stopping) -> active is null, queued has [m1', m2'].
  const bg = {
    id: 90, jobKey: leadKey, chatId: owner, threadId: 0, projectKey: '_root', agentId: 'claude',
    prompt: limitContinuePrompt(), quotaContinuation: true,
    orchestra: { generation: gen1, leader: true, target: 'orchestrator', automatic: true },
  };
  h.holdForLimit(bg, { kind: 'resume' });
  await h.api.dispatch(h.api.leader(), 'recover 1', { automatic: true, from: 'w1' });
  await h.api.dispatch(h.api.leader(), 'recover 2', { automatic: true, from: 'w2' });

  h.setDraining(true);
  h.api.configure({ chatId: owner, threadId: 0, agent: 'codex' });
  assert.equal(h.started.length, 0, 'drainingForRestart does not spawn immediately');
  assert.equal(limitStore(h.state).entries[leadKey], undefined);

  // Simulate crash + JSON reload + recoverJobs().
  const persisted = JSON.parse(JSON.stringify(h.state));
  assert.equal(persisted.orchestra.agent, 'codex');
  assert.equal(persisted.jobs[leadKey].active, null);
  assert.deepEqual(persisted.jobs[leadKey].queued.map(x => [x.prompt, x.agentId, x.explicitConvId, x.orchestra.generation]), [
    ['recover 1', 'codex', null, h.s.generation],
    ['recover 2', 'codex', null, h.s.generation],
  ]);

  // Simulate recoverJobs() from bot.mjs on the reloaded state.
  const recoveredQueues = new Map();
  const recoveredRuns = [];
  for (const [key, saved] of Object.entries(persisted.jobs)) {
    if (Array.isArray(saved.queued)) recoveredQueues.set(key, [...saved.queued]);
  }
  for (const [key, saved] of Object.entries(persisted.jobs)) {
    const first = saved.steer ? { ...saved.steer } : saved.active || recoveredQueues.get(key)?.shift();
    if (first) recoveredRuns.push(first);
    while (recoveredQueues.get(key)?.length) recoveredRuns.push(recoveredQueues.get(key).shift());
  }
  assert.deepEqual(recoveredRuns.map(x => x.prompt), ['recover 1', 'recover 2']);
  assert.ok(recoveredRuns.every(x => x.agentId === 'codex' && x.orchestra.generation === persisted.orchestra.generation && x.explicitConvId === null));
});

test('privacy boundaries: leaving private drops queue; cloud->cloud filters sealed projects; cloud->private drops voice/audio/Siri', async (t) => {
  const h = runtimeHarness(t, { privacy: true, projects: ['app', 'secret'] });
  h.privacy.setPrivate('secret', true);

  // 1. Leaving private orchestrator (vast -> claude): nothing queued in private contour crosses to cloud.
  h.api.configure({ chatId: owner, threadId: 0, agent: 'vast' });
  const vastGen = h.s.generation;
  h.s.events.push({ seq: 1, target: 'orchestrator', text: 'private note', priv: true });
  h.holdForLimit({ id: 1, jobKey: leadKey, chatId: owner, threadId: 0, projectKey: '_root', agentId: 'vast', prompt: 'x', quotaContinuation: true, orchestra: { generation: vastGen, leader: true } }, { kind: 'resume' });
  await h.api.dispatch(h.api.leader(), 'secret owner question about secret project');
  assert.equal(h.getQueue(leadKey).length, 1);

  h.api.configure({ chatId: owner, threadId: 0, agent: 'claude' });
  assert.equal(h.started.length, 0, 'private-contour queue never leaks to cloud');
  assert.equal(h.getQueue(leadKey).length, 0);
  assert.equal(h.state.jobs[leadKey], undefined);
  assert.deepEqual(h.s.events, []);

  // 2. Cloud -> cloud (claude -> agy): sealed project notices/replies/tasks are dropped; public ones survive in order.
  const cloudGen = h.s.generation;
  const tasks = [
    { id: 1, jobKey: leadKey, chatId: owner, threadId: 0, projectKey: '_root', agentId: 'claude', prompt: 'public 1', orchestra: { generation: cloudGen, leader: true, target: 'orchestrator' } },
    { id: 2, jobKey: leadKey, chatId: owner, threadId: 0, projectKey: 'secret', agentId: 'claude', prompt: 'sealed project task', orchestra: { generation: cloudGen, leader: true, target: 'orchestrator' } },
    { id: 3, jobKey: leadKey, chatId: owner, threadId: 0, projectKey: '_root', agentId: 'claude', prompt: 'sealed worker notice', orchestra: { generation: cloudGen, leader: true, target: 'orchestrator', workerNotice: true, sourceProject: 'secret' } },
    { id: 4, jobKey: leadKey, chatId: owner, threadId: 0, projectKey: '_root', agentId: 'claude', prompt: 'sealed return reply', orchestra: { generation: cloudGen, leader: true, target: 'orchestrator', returnProject: 'secret' } },
    { id: 5, jobKey: leadKey, chatId: owner, threadId: 0, projectKey: '_root', agentId: 'claude', prompt: 'public 2', orchestra: { generation: cloudGen, leader: true, target: 'orchestrator', sourceProject: 'app' } },
  ];
  const cloudMigrated = migrateLeaderQueue(tasks, { fromAgent: 'claude', toAgent: 'agy', fromGeneration: cloudGen, toGeneration: 'gen-next', chatId: owner, threadId: 0, privacy: h.privacy });
  assert.deepEqual(cloudMigrated.map(x => x.prompt), ['public 1', 'public 2']);

  // 3. Cloud -> private (claude -> vast): voice, audio, and Siri tasks are dropped; plain text survives in order.
  const voiceMix = [
    { id: 10, jobKey: leadKey, chatId: owner, threadId: 0, projectKey: '_root', agentId: 'claude', prompt: 'plain text 1', orchestra: { generation: cloudGen, leader: true, target: 'orchestrator' } },
    { id: 11, jobKey: leadKey, chatId: owner, threadId: 0, projectKey: '_root', agentId: 'claude', prompt: 'voice turn', orchestra: { generation: cloudGen, leader: true, target: 'orchestrator', voice: true } },
    { id: 12, jobKey: leadKey, chatId: owner, threadId: 0, projectKey: '_root', agentId: 'claude', prompt: 'audio file', audioPath: '/tmp/a.ogg', orchestra: { generation: cloudGen, leader: true, target: 'orchestrator' } },
    { id: 13, jobKey: leadKey, chatId: owner, threadId: 0, projectKey: '_root', agentId: 'claude', prompt: 'siri turn', orchestra: { generation: cloudGen, leader: true, target: 'orchestrator', shortcutId: 'sc1' } },
    { id: 14, jobKey: leadKey, chatId: owner, threadId: 0, projectKey: '_root', agentId: 'claude', prompt: 'plain text 2', orchestra: { generation: cloudGen, leader: true, target: 'orchestrator' } },
  ];
  const privateMigrated = migrateLeaderQueue(voiceMix, { fromAgent: 'claude', toAgent: 'vast', fromGeneration: cloudGen, toGeneration: 'gen-priv', chatId: owner, threadId: 0, privacy: h.privacy });
  assert.deepEqual(privateMigrated.map(x => x.prompt), ['plain text 1', 'plain text 2']);
});

test('approval and provenance restrictions: ownerApproval, quotaContinuation, superseded, stale generation, and duplicates are dropped', () => {
  const gen = 'g1';
  const tasks = [
    { id: 1, jobKey: leadKey, chatId: owner, threadId: 0, projectKey: '_root', agentId: 'claude', prompt: 'ok 1', orchestra: { generation: gen, leader: true, target: 'orchestrator', deliveryId: 'd1' } },
    { id: 1, jobKey: leadKey, chatId: owner, threadId: 0, projectKey: '_root', agentId: 'claude', prompt: 'dup id', orchestra: { generation: gen, leader: true, target: 'orchestrator' } },
    { id: 2, jobKey: leadKey, chatId: owner, threadId: 0, projectKey: '_root', agentId: 'claude', prompt: 'dup delivery', orchestra: { generation: gen, leader: true, target: 'orchestrator', deliveryId: 'd1' } },
    { id: 3, jobKey: leadKey, chatId: owner, threadId: 0, projectKey: '_root', agentId: 'claude', prompt: 'approved', orchestra: { generation: gen, leader: true, target: 'orchestrator', ownerApproval: { id: 'a1' } } },
    { id: 4, jobKey: leadKey, chatId: owner, threadId: 0, projectKey: '_root', agentId: 'claude', prompt: 'quota cont', quotaContinuation: true, orchestra: { generation: gen, leader: true, target: 'orchestrator' } },
    { id: 5, jobKey: leadKey, chatId: owner, threadId: 0, projectKey: '_root', agentId: 'claude', prompt: 'restarted', resumeAfterRestart: true, orchestra: { generation: gen, leader: true, target: 'orchestrator' } },
    { id: 6, jobKey: leadKey, chatId: owner, threadId: 0, projectKey: '_root', agentId: 'claude', prompt: 'superseded', orchestra: { generation: gen, leader: true, target: 'orchestrator', superseded: true } },
    { id: 7, jobKey: leadKey, chatId: owner, threadId: 0, projectKey: '_root', agentId: 'claude', prompt: 'stale gen', orchestra: { generation: 'g0', leader: true, target: 'orchestrator' } },
    { id: 8, jobKey: leadKey, chatId: owner, threadId: 0, projectKey: '_root', agentId: 'claude', prompt: 'worker notice', orchestra: { generation: gen, leader: true, target: 'orchestrator', automatic: true, workerNotice: true, noForward: true, from: 'w1' } },
  ];
  const migrated = migrateLeaderQueue(tasks, { fromAgent: 'claude', toAgent: 'codex', fromGeneration: gen, toGeneration: 'g2', chatId: owner, threadId: 0 });
  assert.deepEqual(migrated.map(x => x.prompt), ['ok 1', 'worker notice']);
  assert.equal(migrated[1].orchestra.workerNotice, true);
  assert.equal(migrated[1].orchestra.noForward, true);
  assert.equal(migrated[1].orchestra.automatic, true);
});

test('explicit cancellation (/orchestrator off) and location change still clear the queue and limit hold', async (t) => {
  const h = runtimeHarness(t);
  h.api.configure({ chatId: owner, threadId: 0, agent: 'claude' });
  const gen1 = h.s.generation;
  h.holdForLimit({ id: 10, jobKey: leadKey, chatId: owner, threadId: 0, projectKey: '_root', agentId: 'claude', prompt: 'x', quotaContinuation: true, orchestra: { generation: gen1, leader: true } }, { kind: 'resume' });
  await h.api.dispatch(h.api.leader(), 'queued before off', { automatic: true, from: 'w1' });
  assert.equal(h.getQueue(leadKey).length, 1);

  // Explicit /orchestrator off clears queue and releases limit hold.
  h.api.disable();
  assert.deepEqual(h.stopped.at(-1), [leadKey, true]);
  assert.equal(h.getQueue(leadKey).length, 0);
  assert.equal(h.limitHeld.has(leadKey), false);
  assert.equal(h.state.jobs[leadKey], undefined);

  // Location change (DM -> forum topic) also clears old location's queue.
  h.api.configure({ chatId: owner, threadId: 0, agent: 'claude' });
  const gen2 = h.s.generation;
  h.holdForLimit({ id: 11, jobKey: leadKey, chatId: owner, threadId: 0, projectKey: '_root', agentId: 'claude', prompt: 'y', quotaContinuation: true, orchestra: { generation: gen2, leader: true } }, { kind: 'resume' });
  await h.api.dispatch(h.api.leader(), 'queued in DM', { automatic: true, from: 'w1' });
  h.api.configure({ chatId: -100555, threadId: 77, agent: 'claude' });
  assert.deepEqual(h.stopped.at(-1), [leadKey, true]);
  assert.equal(h.getQueue(leadKey).length, 0);
  assert.equal(h.limitHeld.has(leadKey), false);
});

test('privateUi keeps returnAgent and shows toast when switching back from private fails', async () => {
  const state = {};
  const privacy = createPrivacy({ state });
  privacy.setReturnAgent('claude');
  const ui = createPrivateUi({
    privacy, isTrusted: true, listProjects: () => ['app'], currentProject: () => 'app',
    vast: { snapshot: async () => ({ unit: null, phase: null }), start: async () => 'starting', stop: async () => {} },
    orchestrator: { enabled: () => true, agent: () => 'vast', configure: () => { throw new Error('save failed'); } },
    fallbackAgent: () => 'agy', idle: null,
  });
  const res = await ui.act({ projectKey: 'app', chatId: 1, threadId: 0 }, 'priv:orch');
  assert.match(res.toast, /save failed/);
  assert.equal(privacy.returnAgent(), 'claude');
});

test('end-to-end bot.mjs: background turn hits Claude limit, two incoming messages queue, provider switches to agy, old limit lifts cleanly', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-leader-switch-'));
  const projects = path.join(home, 'projects');
  const dir = path.join(home, '.local/share/agy-bot');
  fs.mkdirSync(path.join(projects, 'app'), { recursive: true });
  fs.mkdirSync(dir, { recursive: true });

  const claudeRuns = path.join(home, 'claude.runs');
  const agyRuns = path.join(home, 'agy.runs');
  const limitLiftedFlag = path.join(home, 'limit-lifted');
  const claudeCli = path.join(home, 'claude-cli.mjs');
  const agyCli = path.join(home, 'agy-cli.mjs');

  // Fake Claude CLI: hits 5-hour limit until limitLiftedFlag exists, then succeeds.
  fs.writeFileSync(claudeCli, `#!/usr/bin/env node
import fs from 'node:fs';
const args = process.argv.slice(2);
const pIdx = args.indexOf('-p');
const prompt = pIdx >= 0 ? args[pIdx + 1] : '';
fs.appendFileSync(${JSON.stringify(claudeRuns)}, JSON.stringify({ prompt, args }) + '\\n');
if (fs.existsSync(${JSON.stringify(limitLiftedFlag)})) {
  console.log(JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', unifiedWindows: { five_hour: { utilization: 0.05, resetsAt: Math.floor((Date.now() + 5 * 3600_000) / 1000), status: 'allowed' } } } }));
  console.log(JSON.stringify({ type: 'result', is_error: false, result: 'ok', session_id: 'claude-bg-1' }));
  process.exit(0);
}
const resetsAt = Math.floor((Date.now() + 3 * 3600_000) / 1000);
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'claude-bg-1' }));
console.log(JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt, unifiedWindows: { five_hour: { utilization: 1, resetsAt, status: 'rejected' } } } }));
console.log(JSON.stringify({ type: 'result', is_error: true, result: "You've hit your 5-hour limit · resets 4:20pm (Europe/Berlin)", session_id: 'claude-bg-1' }));
process.exit(1);
`, { mode: 0o700 });

  // Fake AGY CLI: records prompt and convId, emits init + result.
  fs.writeFileSync(agyCli, `#!/usr/bin/env node
import fs from 'node:fs';
const args = process.argv.slice(2);
let prompt = '', conv = null;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '-p' || args[i] === '--prompt') prompt = args[i + 1] || '';
  if (args[i] === '--conversation') conv = args[i + 1] || null;
}
if (!prompt) prompt = args[args.length - 1] || '';
fs.appendFileSync(${JSON.stringify(agyRuns)}, JSON.stringify({ prompt, conv }) + '\\n');
console.log(JSON.stringify({ event: 'init', conversation_id: 'agy-leader-1' }));
console.log(JSON.stringify({ event: 'result', result: { response: 'handled by agy', conversation_id: 'agy-leader-1' } }));
`, { mode: 0o700 });

  const initialGen = 'initial-gen-1';
  // Start with an automatic background leader turn in state.jobs so recoverJobs() runs it on Claude and hits the 5-hour limit.
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({
    currentProject: 'app',
    currentAgent: 'claude',
    onboarding: { step: 'done' },
    orchestra: { enabled: true, chatId: 123, threadId: 0, agent: 'claude', convId: null, generation: initialGen, peers: 'off', events: [], audit: [], meetings: [], spend: [], delivered: [] },
    jobs: {
      [leadKey]: {
        active: {
          id: 1, jobKey: leadKey, chatId: 123, threadId: 0, projectKey: 'app', agentId: 'claude',
          workdir: path.join(projects, 'app'), prompt: 'Result (CLI finished): background worker report',
          displayTitle: 'background worker report', explicitConvId: null, quiet: true, preserveMainConv: true,
          jobKeyOverride: leadKey, projectKeyOverride: 'app', agentIdOverride: 'claude', workdirOverride: path.join(projects, 'app'),
          orchestra: { generation: initialGen, leader: true, target: 'orchestrator', automatic: true, from: 'worker-1', noForward: true },
        },
        queued: [],
      },
    },
  }));

  const child = spawn(process.execPath, [path.resolve('src/bot/bot.mjs')], {
    cwd: home,
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    env: {
      HOME: home, PATH: process.env.PATH, OWNER_ID: '123', PROJECTS_DIR: projects,
      CLAUDE_BIN: claudeCli, AGY_BIN: agyCli, DEFAULT_AGENT: 'claude',
      AGY_WORKER_MODE: '1', ORBIT_LANG: 'en',
    },
  });
  t.after(async () => {
    if (child.exitCode === null) await new Promise(resolve => { child.once('exit', resolve); child.kill(); });
    fs.rmSync(home, { recursive: true, force: true });
  });

  let errors = '';
  const sent = [];
  child.stderr.on('data', chunk => { errors += chunk; });
  child.on('message', message => {
    if (message.type !== 'request') return;
    if (message.method === 'sendMessage') sent.push(message.payload);
    child.send({ type: 'response', id: message.id, result: { ok: true, result: { message_id: message.id } } });
  });

  const readState = () => JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  const sendText = (text, message_id) => child.send({
    type: 'update',
    update: { message: { chat: { id: 123, type: 'private' }, from: { id: 123 }, text, message_id } },
  });
  const sendCallback = (data, id = 'cb1') => child.send({
    type: 'update',
    update: { callback_query: { id, from: { id: 123 }, data, message: { message_id: 99, chat: { id: 123, type: 'private' } } } },
  });
  const waitFor = async (fn, ms = 8000) => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (fn()) return;
      await delay(40);
    }
    throw new Error(`Timed out waiting for condition. stderr:\n${errors}`);
  };

  // 1. Background turn on Claude hits the 5-hour limit and parks in limitQueue.
  await waitFor(() => Boolean(readState().limitQueue?.entries?.[leadKey]));
  const heldState = readState();
  assert.equal(heldState.limitQueue.entries[leadKey].status, 'waiting');
  assert.equal(heldState.limitQueue.entries[leadKey].kind, 'resume');
  assert.equal(heldState.jobs[leadKey].active.quotaContinuation, true);

  // 2. Two incoming messages arrive while leader is held on Claude's limit.
  sendText('/o incoming alpha', 11);
  await waitFor(() => (readState().jobs?.[leadKey]?.queued || []).length === 1);
  sendText('/o incoming beta', 12);
  await waitFor(() => {
    const q = readState().jobs?.[leadKey]?.queued || [];
    return q.some(x => x.prompt.includes('incoming alpha') && x.prompt.includes('incoming beta'));
  });

  // 3. Owner manually switches orchestrator provider to agy.
  sendText('/orchestrator agent agy', 13);
  await waitFor(() => fs.existsSync(agyRuns) && fs.readFileSync(agyRuns, 'utf8').trim().split('\n').length >= 1);
  await delay(300);

  const afterSwitch = readState();
  assert.equal(afterSwitch.orchestra.agent, 'agy', errors);
  assert.equal(afterSwitch.limitQueue?.entries?.[leadKey], undefined, 'old Claude limit hold removed for leader');

  const agyLines = fs.readFileSync(agyRuns, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(agyLines.length, 1, 'incoming burst ran once on agy without duplicates');
  assert.equal(agyLines[0].conv, null, 'fresh session on new provider');
  const alphaPos = agyLines[0].prompt.indexOf('incoming alpha');
  const betaPos = agyLines[0].prompt.indexOf('incoming beta');
  assert.ok(alphaPos >= 0 && betaPos > alphaPos, `both incoming messages delivered in order: ${agyLines[0].prompt}`);
  assert.doesNotMatch(agyLines[0].prompt, /background worker report|The limit has been reset/, 'started background turn on Claude was not repeated');

  // 4. Old Claude limit lifts and a limit check runs -> nothing replays or duplicates.
  fs.writeFileSync(limitLiftedFlag, '1');
  sendCallback('lq:now', 'cb-lift');
  await delay(300);
  const claudeLines = fs.readFileSync(claudeRuns, 'utf8').trim().split('\n');
  assert.equal(claudeLines.length, 1, 'Claude was not re-invoked after its old limit lifted');
  assert.equal(fs.readFileSync(agyRuns, 'utf8').trim().split('\n').length, 1, 'no duplicate run on agy');
});
