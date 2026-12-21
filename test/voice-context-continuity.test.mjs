import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connectOrchestra } from '../src/orchestra/orchestra-bot.mjs';
import { createVoiceQueue } from '../src/voice/voice-queue.mjs';

// The owner's dialog with the orchestrator must be one conversation: several spoken phrases, a restart,
// text in between and a compaction/fallback never start from an empty session.
const owner = 42, forum = -100123, leadKey = 'orchestra:leader';
const rid = n => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;

function harness(t) {
  const dir = mkdtempSync(join(tmpdir(), 'voice-continuity-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // `state` is what bot.mjs persists to state.json: a restart rebuilds everything else from a JSON copy of it.
  let state = { onboarding: { step: 'done' }, contexts: {}, jobs: {}, history: {} };
  const dm = { chatId: owner, threadId: 0, projectKey: 'app', agentId: 'a', convId: 'main' };
  const started = [];
  let seq = 10, api;
  function boot() {
    const voiceQueue = createVoiceQueue({ jobs: () => state.jobs, queue: k => state.jobs[k].queued, persist: () => {} });
    api = connectOrchestra({ state, dir, voiceQueue, save: () => {}, owner, now: Date.now, getJobKey: c => `topic:${c.chatId}:${c.threadId}`,
      getProjectDir: p => `/projects/${p}`, registry: { list: () => [{ id: 'a', resolvedBin: true }] },
      trusted: false, listProjects: () => ['app'], activeJobs: new Map(), notifyVoice: () => {},
      getCtx: (chat, thread) => thread ? { ...dm, chatId: forum, threadId: thread, isTopic: true } : dm,
      enqueueTask(ctx, data) {
        const task = { ...data, id: ++seq, chatId: ctx.chatId, threadId: ctx.threadId, projectKey: data.projectKeyOverride,
          agentId: data.agentIdOverride, jobKey: data.jobKeyOverride, workdir: data.workdirOverride };
        const job = state.jobs[task.jobKey] ||= { queued: [] };
        if (job.active) { job.queued.push(task); return { queued: true, taskId: task.id }; }
        job.active = task; started.push(task);
        return { queued: false, taskId: task.id };
      },
      stopJob: () => true, createProjectTopic: async (chatId, projectKey) => ({ chatId, threadId: 77, projectKey, isTopic: true, convId: null, agentId: 'a' }),
      topicDeepLink: () => 'link', tgSend: async () => {} });
  }
  boot();
  t.after(() => api.close());
  return {
    get api() { return api; }, get state() { return state; }, started, dm,
    // bot.mjs restart: only the persisted state survives; queues and call maps in memory are gone.
    restart() { api.close(); state = JSON.parse(JSON.stringify(state)); for (const j of Object.values(state.jobs)) j.active = null; boot(); },
    async on() { await api.command(dm, '/orchestrator', 'on', false); assert.ok(state.orchestra?.enabled); },
    // What runTaskBody does for a leader turn: pick the session, build the prompt, run, report the finished session id.
    begin(task) {
      task.explicitConvId = api.resumeId(task);
      return { resumed: task.explicitConvId, prompt: api.context(task, task.prompt, null, task.explicitConvId) };
    },
    async end(task, answer, cliId) {
      await api.finish(task, cliId ?? task.explicitConvId ?? `cli-${task.id}`, answer, true);
      const job = state.jobs[task.jobKey]; if (job?.active === task) job.active = job.queued.shift() || null;
    },
    async run(task, answer, cliId) {
      const out = this.begin(task);
      await this.end(task, answer, cliId);
      return out;
    },
    async say(text, callId, n) {
      const before = started.length;
      await api.talk({ targets: ['orchestrator'], text, callId, seq: n, requestId: rid(n) }, 's');
      return started.at(-1) && started.length > before ? started.at(-1) : state.jobs['orchestra:call:' + callId].queued.at(-1);
    },
  };
}

const SESSION = 'leader-session-a';

test('several phrases of a call, a restart and the next phrase stay in one session', async t => {
  const h = harness(t);
  await h.on();
  h.api.initLeader({ leader: true, generation: h.state.orchestra.generation }, SESSION);
  h.state.orchestra.convId = SESSION;
  let n = 0;
  for (const [q, a] of [['status of the stuck payouts', 'Two payouts are stuck.'], ['which project is that', 'The Acme one.'], ['and the audience?', 'About forty users.']]) {
    const task = await h.say(q, 'call-1', ++n);
    const { resumed } = await h.run(task, a);
    assert.equal(resumed, SESSION, `phrase ${n} resumes the leader session`);
  }
  assert.equal(h.state.orchestra.convId, SESSION, 'the call never replaces the leader session');
  assert.equal(h.api.callSession('call-1'), SESSION);

  h.restart();
  assert.equal(h.api.callSession('call-1'), SESSION, 'call to session map survives a restart');
  const after = await h.say('so what about the payouts?', 'call-1', ++n);
  const { resumed, prompt } = await h.run(after, 'The two Acme payouts.');
  assert.equal(resumed, SESSION, 'the first phrase after a restart is not a first phrase');
  assert.ok(!prompt.includes('Earlier lines'), 'nothing is missing from a session that has the whole dialog');
  assert.equal(h.state.orchestra.convId, SESSION);
});

test('a new call after a restart joins the leader session instead of starting empty', async t => {
  const h = harness(t);
  await h.on();
  h.state.orchestra.convId = SESSION;
  const first = await h.say('tell me about the release', 'call-A', 1);
  await h.run(first, 'Hi.');
  h.restart();
  const fresh = await h.say('where did we stop?', 'call-B', 1);
  assert.equal((await h.run(fresh, 'Here.')).resumed, SESSION);
  assert.equal(h.state.orchestra.convId, SESSION);
});

test('a call that shares the leader session forks when the leader becomes busy, and rejoins its own fork', async t => {
  const h = harness(t);
  await h.on();
  h.state.orchestra.convId = SESSION;
  const one = await h.say('remember the number seventeen', 'call-1', 1);
  assert.equal((await h.run(one, 'Seventeen noted.')).resumed, SESSION);
  await h.api.dispatch(h.api.leader(), 'background delivery', { automatic: true, workerNotice: true });
  assert.ok(h.state.jobs[leadKey].active, 'leader is mid-turn');
  const two = await h.say('what number did I say', 'call-1', 2);
  const forked = await h.run(two, 'Seventeen.', 'FORK-SESSION');
  assert.equal(forked.resumed, null, 'one session is never resumed by two writers');
  assert.equal(two.orchestra.forkedLane, true);
  assert.equal(h.state.orchestra.convId, SESSION);
  const three = await h.say('and one more thing', 'call-1', 3);
  assert.equal((await h.run(three, 'Ok.')).resumed, 'FORK-SESSION', 'the rest of the call stays in its own session');
});

test('a fresh session of a call is seeded with the last dialog lines, voice and text alike', async t => {
  const h = harness(t);
  await h.on();
  h.state.orchestra.convId = SESSION;
  const one = await h.say('remember the number seventeen', 'call-1', 1);
  await h.run(one, 'Seventeen noted.');
  const leaderBusy = await h.api.dispatch(h.api.leader(), 'background delivery', { automatic: true, workerNotice: true });
  assert.ok(leaderBusy.taskId);
  h.begin(h.state.jobs[leadKey].active);
  // Drop the call mapping the way a lost entry would, so the next phrase has to pick a session again.
  h.state.orchestra.callSessions = {};
  const two = await h.say('what number did I say', 'call-2', 1);
  const forked = await h.run(two, 'Seventeen.', 'FORK-SESSION');
  assert.equal(forked.resumed, null, 'the busy leader session is not resumed twice');
  assert.equal(two.orchestra.forkedLane, true);
  assert.equal(h.state.orchestra.convId, SESSION, 'the fork does not hijack the leader id');
  assert.equal(h.api.callSession('call-2'), 'FORK-SESSION');
  assert.match(forked.prompt, /remember the number seventeen/, 'earlier voice line is mixed in');
  assert.match(forked.prompt, /Seventeen noted/);
  // The leader finishes its delivery, then the owner types: the leader session learns what the call said.
  const lead = h.state.jobs[leadKey].active;
  await h.end(lead, 'Delivery handled.');
  const text = await h.api.dispatch(h.api.leader(), 'and what did we say on the call?', {});
  const leadTask = h.state.jobs[leadKey].active;
  assert.equal(leadTask.id, text.taskId);
  const { resumed, prompt } = await h.run(leadTask, 'You said seventeen.');
  assert.equal(resumed, SESSION);
  assert.match(prompt, /what number did I say/);
  assert.match(prompt, /\[voice\]/);
});

test('a session the CLI lost is forgotten and the next turn starts new with the dialog tail', async t => {
  const h = harness(t);
  await h.on();
  h.state.orchestra.convId = SESSION;
  const one = await h.say('the codeword is nebula', 'call-1', 1);
  await h.run(one, 'Codeword nebula.');
  h.api.forgetSession(SESSION);
  assert.equal(h.state.orchestra.convId, null);
  assert.equal(h.api.callSession('call-1'), null);
  const two = await h.say('what is the codeword', 'call-1', 2);
  const { resumed, prompt } = await h.run(two, 'Example Platform.');
  assert.equal(resumed, null);
  assert.match(prompt, /the codeword is nebula/);
  assert.equal(h.state.orchestra.convId, `cli-${two.id}`, 'the new session becomes the leader session');
});

test('the dialog tail is bounded, redacted and skipped in the private contour', async t => {
  const h = harness(t);
  await h.on();
  for (let i = 1; i <= 40; i++) {
    const task = await h.say(`line ${i} token: secret${i}`, 'call-1', i);
    await h.run(task, `reply ${i} ${'x'.repeat(2000)}`, `cli-${i}`);
  }
  assert.ok(h.state.orchestra.dialog.length <= 24);
  assert.ok(h.state.orchestra.dialog.every(e => e.reply.length <= 360 && !/secret\d/.test(e.user)));
  const probe = { id: 999, agentId: 'a', projectKey: '_root', orchestra: { leader: true, voice: true, callLane: true, callId: 'x', generation: h.state.orchestra.generation } };
  const ctx = h.api.context(probe, 'q', null, null);
  assert.equal((ctx.match(/Owner: line/g) || []).length, 8);
});
