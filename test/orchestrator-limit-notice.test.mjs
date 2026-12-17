import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connectOrchestra } from '../src/orchestra/orchestra-bot.mjs';
import { createPrivacy } from '../src/private/privacy.mjs';
import { recordQuotaHold } from '../src/bot/quota-pause.mjs';
import { holdEntry, limitStore } from '../src/bot/limit-queue.mjs';
import { ownerTurn, placeVoiceTask } from '../src/voice/voice-queue.mjs';

process.env.ORBIT_LANG = 'en';

const owner = 42;
const forum = -100123;

function defaultAgents() {
  return [
    { id: 'claude', name: 'Claude Code', shortName: 'Claude', resolvedBin: '/bin/claude' },
    { id: 'codex', name: 'Codex CLI', shortName: 'Codex', resolvedBin: '/bin/codex' },
    { id: 'agy', name: 'Antigravity', shortName: 'AGY', resolvedBin: '/bin/agy' },
    { id: 'gemini', name: 'Gemini CLI', shortName: 'Gemini', resolvedBin: null },
    { id: 'vast', name: 'Vast', shortName: 'Vast', resolvedBin: '/bin/vast' },
  ];
}

function setup(t, opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'orch-limit-'));
  const state = opts.state || { onboarding: { step: 'done' }, contexts: {}, jobs: {}, history: {} };
  let clock = opts.nowStart ?? Date.UTC(2026, 11, 17, 12, 0);
  const sent = [];
  const edited = [];
  const tasks = [];
  const stopCalls = [];
  const logs = [];
  const agentsList = opts.agents || defaultAgents();
  const dm = { chatId: owner, threadId: 0, projectKey: opts.projectKey || 'app', agentId: opts.initialAgent || 'claude', convId: 'main' };
  const getCtx = (chat, thread) => (thread ? { ...state.contexts[`${chat}:${thread}`] } : { ...dm });
  const registry = {
    list: () => agentsList,
    getExact: (id) => agentsList.find((a) => a.id === id) || null,
  };
  const formatCalls = [];
  const formatReset = opts.formatReset === undefined
    ? ((epochMs) => {
        formatCalls.push(epochMs);
        return `16:20 (owner-tz @${epochMs})`;
      })
    : opts.formatReset;
  const api = connectOrchestra({
    state, dir, owner,
    save: opts.save || (() => {}),
    getCtx,
    getJobKey: (c) => `t:${c.threadId}`,
    getProjectDir: (p) => `/p/${p}`,
    registry,
    trusted: opts.trusted ?? false,
    client: opts.client ?? false,
    privacy: opts.privacy,
    listProjects: () => ['app', 'secret'],
    activeJobs: opts.activeJobs || new Map(),
    enqueueTask: opts.enqueueTask || ((ctx, data) => {
      const task = { ...data, id: tasks.length + 1, chatId: ctx.chatId, threadId: ctx.threadId, agentId: data.agentIdOverride, jobKey: data.jobKeyOverride };
      tasks.push(task);
      return { queued: false, taskId: task.id };
    }),
    stopJob: (key, clear) => { stopCalls.push({ key, clear }); return true; },
    ...(opts.handoffLeader ? { handoffLeader: opts.handoffLeader } : {}),
    createProjectTopic: async (chatId, k, title, o) => {
      const c = { chatId, threadId: 11, isTopic: true, projectKey: k, agentId: o.agentId, models: {}, efforts: {} };
      state.contexts[`${chatId}:11`] = c;
      return c;
    },
    topicDeepLink: (chatId, threadId) => `https://t.me/c/${Math.abs(chatId)}/${threadId}`,
    tgSend: async (chatId, threadId, text, sendOpts = {}) => {
      const message_id = 100 + sent.length + 1;
      sent.push({ message_id, chatId, threadId, text, ...sendOpts });
      return { message_id };
    },
    editLimitNotice: opts.editLimitNotice === false ? null : async (chatId, messageId, text, reply_markup) => {
      edited.push({ chatId, messageId, text, reply_markup });
      return { ok: true };
    },
    now: () => clock,
    ...(formatReset !== null ? { formatReset } : {}),
    providerLimited: opts.providerLimited || (() => false),
    limitCooldownMs: opts.limitCooldownMs ?? 5 * 60_000,
    log: (entry) => logs.push(entry),
  });
  t.after(() => { api.close(); rmSync(dir, { recursive: true, force: true }); });
  return {
    api, state, s: state.orchestra, sent, edited, tasks, stopCalls, logs, formatCalls, dm,
    leaderCtx: () => state.contexts[`${forum}:11`],
    setNow: (ms) => { clock = ms; },
    advance: (ms) => { clock += ms; },
  };
}

const buttonsOf = (msg) => msg?.reply_markup?.inline_keyboard?.flat() || [];

test('owner message when leader is parked gets queue confirmation, reason, formatOwnerReset time and provider menu button', async (t) => {
  const { api, s, sent, formatCalls, leaderCtx } = setup(t);
  await api.command({ chatId: forum, threadId: 1, projectKey: 'app', agentId: 'claude' }, '/orchestrator', 'on', true);
  const ctx = leaderCtx();
  const until = Date.UTC(2026, 11, 17, 15, 20);
  const before = sent.length;

  const res = await api.notifyLimit(ctx, {
    agentId: 'claude', limitKind: 'five_hour', until, episodeAt: 1000, replyToMsgId: 77, actor: owner,
  });

  assert.equal(res.sent, true);
  assert.equal(sent.length, before + 1);
  assert.deepEqual(formatCalls, [until]);
  const msg = sent.at(-1);
  assert.equal(msg.chatId, forum);
  assert.equal(msg.threadId, 11);
  assert.equal(msg.reply_parameters.message_id, 77);
  assert.match(msg.text, /Message queued/);
  assert.match(msg.text, /Claude 5-hour limit/);
  assert.match(msg.text, /16:20 \(owner-tz @/);
  assert.match(msg.text, /not switched automatically/i);
  assert.equal(s.agent, 'claude', 'no auto-switch happens');
  const btns = buttonsOf(msg);
  assert.equal(btns.length, 1);
  assert.equal(btns[0].callback_data, 'orch:agents');
});

test('all limit kinds and missing/invalid reset time render cleanly without throwing', async (t) => {
  const { api, sent, leaderCtx } = setup(t, {
    formatReset: (ms) => (ms === 999 ? (() => { throw new Error('boom'); })() : `at-${ms}`),
  });
  await api.command({ chatId: forum, threadId: 1, projectKey: 'app', agentId: 'claude' }, '/orchestrator', 'on', true);
  const ctx = leaderCtx();

  await api.notifyLimit(ctx, { agentId: 'claude', limitKind: 'weekly', until: 2000, episodeAt: 1, actor: owner });
  assert.match(sent.at(-1).text, /Claude weekly limit; reset: at-2000/);

  await api.notifyLimit(ctx, { agentId: 'claude', limitKind: 'opus', until: 3000, episodeAt: 2, actor: owner });
  assert.match(sent.at(-1).text, /Claude Opus limit; reset: at-3000/);

  await api.notifyLimit(ctx, { agentId: 'codex', limitKind: 'usage', until: null, episodeAt: 3, actor: owner });
  assert.match(sent.at(-1).text, /Codex limit; reset time unknown/);

  await api.notifyLimit(ctx, { agentId: 'claude', limitKind: 'five_hour', until: 999, episodeAt: 4, actor: owner });
  assert.match(sent.at(-1).text, /Claude 5-hour limit; reset time unknown/);
});

test('anti-spam: burst within cooldown sends once, updates edit in place, new episode or elapsed cooldown sends fresh', async (t) => {
  const { api, sent, edited, leaderCtx, advance } = setup(t, { limitCooldownMs: 60_000 });
  await api.command({ chatId: forum, threadId: 1, projectKey: 'app', agentId: 'claude' }, '/orchestrator', 'on', true);
  const ctx = leaderCtx();
  const base = sent.length;
  const u1 = Date.UTC(2026, 11, 17, 15, 20);
  const u2 = Date.UTC(2026, 11, 17, 17, 0);

  // Concurrent burst in the same tick: only one send.
  const [r1, r2, r3] = await Promise.all([
    api.notifyLimit(ctx, { agentId: 'claude', limitKind: 'five_hour', until: u1, episodeAt: 100, actor: owner }),
    api.notifyLimit(ctx, { agentId: 'claude', limitKind: 'five_hour', until: u1, episodeAt: 100, actor: owner }),
    api.notifyLimit(ctx, { agentId: 'claude', limitKind: 'five_hour', until: u1, episodeAt: 100, actor: owner }),
  ]);
  assert.equal(r1.sent, true);
  assert.equal(r2.suppressed, true);
  assert.equal(r3.suppressed, true);
  assert.equal(sent.length, base + 1);
  assert.equal(edited.length, 0);

  // Another owner message 10s later with same details: suppressed, no edit, no new send.
  advance(10_000);
  const r4 = await api.notifyLimit(ctx, { agentId: 'claude', limitKind: 'five_hour', until: u1, episodeAt: 100, actor: owner });
  assert.equal(r4.suppressed, true);
  assert.equal(sent.length, base + 1);
  assert.equal(edited.length, 0);

  // Reset time updated by probe within cooldown: edits the single existing notice in place.
  advance(10_000);
  const r5 = await api.notifyLimit(ctx, { agentId: 'claude', limitKind: 'five_hour', until: u2, episodeAt: 100, actor: owner });
  assert.equal(r5.edited, true);
  assert.equal(sent.length, base + 1);
  assert.equal(edited.length, 1);
  assert.equal(edited[0].messageId, sent.at(-1).message_id);
  assert.match(edited[0].text, new RegExp(String(u2)));

  // After cooldown expires: sends a fresh confirmation.
  advance(61_000);
  const r6 = await api.notifyLimit(ctx, { agentId: 'claude', limitKind: 'five_hour', until: u2, episodeAt: 100, actor: owner });
  assert.equal(r6.sent, true);
  assert.equal(sent.length, base + 2);

  // New pause episode (different episodeAt) immediately sends a fresh notice even within cooldown.
  advance(5_000);
  const r7 = await api.notifyLimit(ctx, { agentId: 'claude', limitKind: 'five_hour', until: u2, episodeAt: 200, actor: owner });
  assert.equal(r7.sent, true);
  assert.equal(sent.length, base + 3);
});

test('provider menu button is owner-only, opens standard picker with only available allowed providers, and never auto-switches', async (t) => {
  const { api, state, s, sent, stopCalls, leaderCtx } = setup(t, {
    trusted: true,
    providerLimited: (id) => id === 'agy',
  });
  await api.command({ chatId: forum, threadId: 1, projectKey: 'app', agentId: 'claude' }, '/orchestrator', 'on', true);
  const ctx = leaderCtx();
  // vast is installed and trusted, but not ready -> excluded. agy is limited -> excluded. gemini is not installed -> excluded.
  // Only codex is available and allowed.
  assert.deepEqual(api.availableProviders(ctx), ['codex']);

  const before = sent.length;
  // Non-owner notifyLimit is rejected.
  const denied = await api.notifyLimit(ctx, { agentId: 'claude', limitKind: 'five_hour', until: 5000, episodeAt: 1, actor: owner + 1 });
  assert.equal(denied.sent, false);
  assert.equal(sent.length, before);

  // Owner gets notice with orch:agents button.
  await api.notifyLimit(ctx, { agentId: 'claude', limitKind: 'five_hour', until: 5000, episodeAt: 1, actor: owner });
  assert.equal(sent.length, before + 1);
  const notice = sent.at(-1);
  const switchBtn = buttonsOf(notice).find((b) => b.callback_data === 'orch:agents');
  assert.ok(switchBtn);

  // Non-owner clicking orch:agents is rejected and does not touch notice or send anything.
  const noEdit = () => assert.fail('limit notice must remain intact');
  assert.equal(await api.callback(ctx, 'orch:agents', noEdit, owner + 1, notice.message_id), false);
  assert.equal(sent.length, before + 1);
  assert.equal(s.agent, 'claude');

  // Owner clicking orch:agents opens the standard leader picker as a separate message (leaving notice intact).
  await api.callback(ctx, 'orch:agents', noEdit, owner, notice.message_id);
  assert.equal(sent.length, before + 2);
  const picker = sent.at(-1);
  assert.match(picker.text, /Pick the leader/);
  assert.match(picker.text, /waiting messages stay in the queue on a compatible switch/i);
  assert.match(picker.text, /privacy/i);
  const pickerButtons = buttonsOf(picker);
  assert.deepEqual(pickerButtons.map((b) => b.text), ['codex', '‹ Back']);
  assert.equal(s.agent, 'claude', 'opening picker still does not switch');

  // Non-owner trying to invoke the generated token button is also rejected.
  const codexBtn = pickerButtons[0];
  let editedMenu = null;
  assert.equal(await api.callback(ctx, codexBtn.callback_data, (p) => { editedMenu = p; }, owner + 1, picker.message_id), false);
  assert.equal(editedMenu, null);
  assert.equal(s.agent, 'claude');

  // Owner explicitly picking codex goes through standard action='agent' -> configure().
  const prevGen = s.generation;
  s.convId = 'old-lead-conv';
  await api.callback(ctx, codexBtn.callback_data, (p) => { editedMenu = p; }, owner, picker.message_id);
  assert.equal(s.agent, 'codex');
  assert.notEqual(s.generation, prevGen, 'generation rotated via configure()');
  assert.equal(s.convId, null, 'new leader dialog starts on provider switch');
  assert.ok(stopCalls.some((c) => c.key === 'orchestra:leader'), 'leader job stopped/handed off on switch');
  assert.match(editedMenu.text, /Orchestrator on · codex/);

  // Once Vast becomes ready, trusted owner sees it as available too.
  state.vastSession = { phase: 'ready' };
  assert.deepEqual(api.availableProviders(ctx), ['claude', 'vast']);
});

test('no provider button when no allowed alternative is available (quota hold, private leader, sealed client project)', async (t) => {
  // 1. All other installed providers are quota-held.
  {
    const { api, state, sent, leaderCtx } = setup(t, { trusted: false });
    await api.command({ chatId: forum, threadId: 1, projectKey: 'app', agentId: 'claude' }, '/orchestrator', 'on', true);
    const ctx = leaderCtx();
    const nowMs = Date.UTC(2026, 11, 17, 12, 0);
    recordQuotaHold(state, 'codex', nowMs + 3600_000, nowMs);
    recordQuotaHold(state, 'agy', nowMs + 3600_000, nowMs);
    assert.deepEqual(api.availableProviders(ctx), []);

    await api.notifyLimit(ctx, { agentId: 'claude', limitKind: 'five_hour', until: nowMs + 3600_000, episodeAt: 1, actor: owner });
    const notice = sent.at(-1);
    assert.match(notice.text, /Message queued/);
    assert.equal(buttonsOf(notice).length, 0, 'button omitted when no alternative is available');

    // Even if an older orch:agents button is clicked later, it renders the safe empty screen + Back.
    await api.callback(ctx, 'orch:agents', () => assert.fail('must not edit notice'), owner, notice.message_id);
    const emptyPicker = sent.at(-1);
    assert.match(emptyPicker.text, /No other allowed provider/);
    assert.deepEqual(buttonsOf(emptyPicker).map((b) => b.text), ['‹ Back']);
  }

  // 2. Private leader (vast): cloud providers are NOT offered.
  {
    const state = { onboarding: { step: 'done' }, contexts: {}, jobs: {}, history: {}, vastSession: { phase: 'ready' } };
    const privacy = createPrivacy({ state });
    const { api, leaderCtx } = setup(t, { state, trusted: true, privacy, initialAgent: 'vast' });
    await api.command({ chatId: forum, threadId: 1, projectKey: 'app', agentId: 'vast' }, '/orchestrator', 'on', true);
    assert.deepEqual(api.availableProviders(leaderCtx()), []);
  }

  // 3. Client mode with a sealed private project: cloud providers are NOT allowed.
  {
    const state = { onboarding: { step: 'done' }, contexts: {}, jobs: {}, history: {}, privacy: { projects: { secret: { granted: false, at: 1 } } } };
    const privacy = createPrivacy({ state });
    const { api, leaderCtx } = setup(t, { state, trusted: false, client: true, privacy, projectKey: 'secret', initialAgent: 'claude' });
    await api.command({ chatId: forum, threadId: 1, projectKey: 'secret', agentId: 'claude' }, '/orchestrator', 'on', true);
    assert.deepEqual(api.availableProviders(leaderCtx()), []);
  }
});

test('/o in orchestrator topic suppresses duplicate Queued line when enqueueTask reports limit:true', async (t) => {
  const { api, sent, dm, leaderCtx } = setup(t, {
    enqueueTask: () => ({ queued: true, taskId: 1, limit: true }),
  });
  await api.command({ chatId: forum, threadId: 1, projectKey: 'app', agentId: 'claude' }, '/orchestrator', 'on', true);
  const ctx = leaderCtx();
  const before = sent.length;

  await api.command(ctx, '/o', 'check status');
  assert.equal(sent.length, before, 'leader topic relies on limit notice instead of redundant Queued line');

  await api.command(dm, '/o', 'check status from dm');
  assert.equal(sent.length, before + 1, 'DM still gets routing confirmation');
  assert.match(sent.at(-1).text, /Queued/);
});

test('bot.mjs and orchestra-bot.mjs wiring: formatOwnerReset dependency and all 3 leader limit entry points', () => {
  const botSrc = readFileSync(new URL('../src/bot/bot.mjs', import.meta.url), 'utf8');
  const orchBotSrc = readFileSync(new URL('../src/orchestra/orchestra-bot.mjs', import.meta.url), 'utf8');

  assert.match(orchBotSrc, /import\(['"]\.\.\/quota-owner-time\.mjs['"]\)/, 'loads src/quota-owner-time.mjs');
  assert.match(orchBotSrc, /formatOwnerReset/, 'uses formatOwnerReset(epochMs)');
  assert.match(botSrc, /const isOwnerLeaderTurn = \(task\) => Boolean\(task\?\.orchestra\?\.leader && !task\.orchestra\.voice && ownerTurn\(task\)\)/);
  assert.match(botSrc, /providerLimited:\s*\(id, at\) => quotaHeldUntil\(state, id, at\) > 0 \|\| \(id === 'claude' && claudePool\.limitFor\(\{\}\)\.until > at\)/);
  assert.match(botSrc, /editLimitNotice:/);

  const notifyCalls = botSrc.match(/await orchestra\.notifyLimit\(/g) || [];
  assert.equal(notifyCalls.length, 3, 'wired in enqueueTask limitHeld, runTaskBody pre-run gate, and runTaskBody limitHold');
});

test('background-parked leader: silent on background park, owner incoming gets one notice and can switch via standard menu', async (t) => {
  const limitHeld = new Map();
  const queues = new Map();
  const isOwnerLeaderTurn = (task) => Boolean(task?.orchestra?.leader && !task.orchestra.voice && ownerTurn(task));
  let seq = 1;
  let apiRef;
  let stateRef;
  const until = Date.UTC(2026, 11, 17, 16, 20);

  const enqueueTask = async (ctx, taskData) => {
    const prepared = apiRef.prepare(ctx, taskData);
    const jobKey = prepared.jobKeyOverride || 'orchestra:leader';
    const task = {
      id: seq++, jobKey, chatId: ctx.chatId, threadId: ctx.threadId,
      projectKey: prepared.projectKeyOverride || ctx.projectKey,
      agentId: prepared.agentIdOverride || ctx.agentId,
      ...prepared,
    };
    if (limitHeld.has(jobKey)) {
      const q = queues.get(jobKey) || [];
      queues.set(jobKey, q);
      placeVoiceTask(q, task);
      const entry = limitStore(stateRef).entries[jobKey];
      if (isOwnerLeaderTurn(task)) {
        await apiRef.notifyLimit(ctx, {
          agentId: entry?.agentId || task.agentId,
          limitKind: entry?.limitKind || 'usage',
          until: entry?.until || null,
          episodeAt: entry?.at ?? null,
          replyToMsgId: task.userMsgId || null,
          actor: owner,
        });
      }
      return { queued: true, taskId: task.id, limit: true };
    }
    return { queued: false, taskId: task.id };
  };

  const ctxObj = setup(t, { enqueueTask });
  apiRef = ctxObj.api;
  stateRef = ctxObj.state;
  const { api, state, s, sent, leaderCtx } = ctxObj;
  await api.command({ chatId: forum, threadId: 1, projectKey: 'app', agentId: 'claude' }, '/orchestrator', 'on', true);
  const ctx = leaderCtx();
  const baseSent = sent.length;

  // Step 1: A background worker reply parks the leader in limitHeld -> NO message in topic.
  const bgTask = {
    id: seq++, jobKey: 'orchestra:leader', chatId: ctx.chatId, threadId: ctx.threadId,
    projectKey: '_root', agentId: 'claude', prompt: 'Result (CLI finished): ok',
    orchestra: { generation: s.generation, leader: true, automatic: true, from: 'worker-1' },
  };
  limitHeld.set('orchestra:leader', bgTask);
  holdEntry(state, bgTask, { convId: 'lead-1', until, limitKind: 'five_hour', source: 'event', project: '_root', now: Date.UTC(2026, 11, 17, 12, 0) });
  // Another background event arrives while parked -> still silent.
  await enqueueTask(ctx, { prompt: 'another worker report', orchestra: { generation: s.generation, leader: true, automatic: true, from: 'worker-2' } });
  assert.equal(sent.length, baseSent, 'background events stay silent while leader is parked');

  // Step 2: Owner sends incoming message in orchestrator topic -> queued + notice with reason, reset, provider button.
  const r1 = await enqueueTask(ctx, { prompt: 'status update?', displayTitle: 'status update?', userMsgId: 501 });
  assert.equal(r1.queued, true);
  assert.equal(r1.limit, true);
  assert.equal(sent.length, baseSent + 1);
  const notice = sent.at(-1);
  assert.equal(notice.reply_parameters.message_id, 501);
  assert.match(notice.text, /Message queued/);
  assert.match(notice.text, /Claude 5-hour limit/);
  assert.match(notice.text, new RegExp(String(until)));
  assert.equal(s.agent, 'claude');

  // Step 3: Owner sends a second message immediately -> merged in queue, NO duplicate notice.
  await enqueueTask(ctx, { prompt: 'also check deploy', displayTitle: 'also check deploy', userMsgId: 502 });
  assert.equal(sent.length, baseSent + 1, 'no spam on burst');
  assert.equal(queues.get('orchestra:leader')[0].prompt, 'status update?\nalso check deploy');

  // Step 4: Owner clicks provider button -> standard menu -> picks codex.
  await api.callback(ctx, 'orch:agents', () => assert.fail('must not overwrite notice'), owner, notice.message_id);
  const picker = sent.at(-1);
  const codexBtn = buttonsOf(picker).find((b) => b.text === 'codex');
  assert.ok(codexBtn);
  let menuAfter = null;
  await api.callback(ctx, codexBtn.callback_data, (p) => { menuAfter = p; }, owner, picker.message_id);
  assert.equal(s.agent, 'codex');
  assert.match(menuAfter.text, /Orchestrator on · codex/);
});

test('save failure on provider button and /orchestrator agent sends explicit safe reply without leaking internals', async (t) => {
  let failSave = false;
  const fakeSecret = 'FAKE_' + 'X'.repeat(20);
  const { api, sent, logs, leaderCtx } = setup(t, {
    save: () => {
      if (failSave) throw new Error(`ENOSPC: no space left on device, open /var/private/state.json token=${fakeSecret}`);
    },
  });
  await api.command({ chatId: forum, threadId: 1, projectKey: 'app', agentId: 'claude' }, '/orchestrator', 'on', true);
  const ctx = leaderCtx();

  await api.notifyLimit(ctx, { agentId: 'claude', limitKind: 'five_hour', until: 5000, episodeAt: 1, actor: owner });
  const notice = sent.at(-1);
  await api.callback(ctx, 'orch:agents', () => assert.fail('must not overwrite notice'), owner, notice.message_id);
  const picker = sent.at(-1);
  const codexBtn = buttonsOf(picker).find((b) => b.text === 'codex');
  assert.ok(codexBtn);

  failSave = true;
  let errorView = null;
  await api.callback(ctx, codexBtn.callback_data, (p) => { errorView = p; }, owner, picker.message_id);
  assert.ok(errorView, 'button save failure sends an explicit reply in chat');
  assert.match(errorView.text, /Could not switch the leader and save state/);
  assert.doesNotMatch(errorView.text, /ENOSPC|\/var\/private|FAKE_X/);
  assert.deepEqual(buttonsOf(errorView).map((b) => b.text), ['‹ Back']);
  assert.equal(logs.at(-1)?.event, 'orchestra.agent.switch');
  assert.doesNotMatch(logs.at(-1)?.error || '', /FAKE_X/);
  assert.match(logs.at(-1)?.error || '', /\[hidden\]/);

  // Same explicit safe reply when switching via /orchestrator agent.
  const beforeCmd = sent.length;
  await api.command(ctx, '/orchestrator', 'agent agy');
  assert.equal(sent.length, beforeCmd + 1);
  assert.match(sent.at(-1).text, /Could not switch the leader and save state/);
  assert.doesNotMatch(sent.at(-1).text, /ENOSPC|\/var\/private|FAKE_X/);
});

test('combined behavioral check (with 201035c leader-switch and 50db081 quota-owner-time): queue preservation, privacy and button save-error rollback', async (t) => {
  let switchLeaderJob = null;
  let quotaTime = null;
  try {
    ({ switchLeaderJob } = await import('../src/orchestra/leader-switch.mjs'));
    quotaTime = await import('../src/quota-owner-time.mjs');
  } catch (err) {
    if (err?.code === 'ERR_MODULE_NOT_FOUND') {
      t.skip('combined siblings 201035c / 50db081 not present on standalone notification branch');
      return;
    }
    throw err;
  }

  const limitHeld = new Map();
  const queues = new Map();
  const activeJobs = new Map();
  const startingJobs = new Set();
  const started = [];
  const isOwnerLeaderTurn = (task) => Boolean(task?.orchestra?.leader && !task.orchestra.voice && ownerTurn(task));
  let seq = 1;
  let failSave = false;
  let apiRef;
  let stateRef;
  const fakeSecret = 'FAKE_' + 'X'.repeat(20);
  const until = Date.UTC(2026, 11, 17, 13, 20); // 16:20 UTC+3

  const state = {
    onboarding: { step: 'done' }, contexts: {}, jobs: {}, history: {},
    privacy: { projects: { secret: { granted: false, at: 1 } } },
  };
  const privacy = createPrivacy({ state });
  const save = () => {
    if (failSave) throw new Error(`ENOSPC: no space left on device, open /var/private/state.json token=${fakeSecret}`);
  };
  const releaseLimitHold = (jobKey) => {
    const had = limitHeld.delete(jobKey);
    if (limitStore(state).entries[jobKey]) delete limitStore(state).entries[jobKey];
    return had;
  };
  const handoffLeader = (opts) => switchLeaderJob({
    ...opts, privacy, state, queues, activeJobs, startingJobs, limitHeld, drainingForRestart: false,
    save, releaseLimitHold, scheduleLimitSummary() {}, stopActiveJob() {},
    startTask: (task) => { started.push(task); },
  });

  const enqueueTask = async (ctx, taskData) => {
    const prepared = apiRef.prepare(ctx, taskData);
    const jobKey = prepared.jobKeyOverride || 'orchestra:leader';
    const task = {
      id: seq++, jobKey, chatId: ctx.chatId, threadId: ctx.threadId,
      projectKey: prepared.projectKeyOverride || ctx.projectKey,
      agentId: prepared.agentIdOverride || ctx.agentId,
      ...prepared,
    };
    if (limitHeld.has(jobKey)) {
      const q = queues.get(jobKey) || [];
      queues.set(jobKey, q);
      placeVoiceTask(q, task);
      stateRef.jobs[jobKey] = { active: limitHeld.get(jobKey), queued: [...q] };
      const entry = limitStore(stateRef).entries[jobKey];
      if (isOwnerLeaderTurn(task)) {
        await apiRef.notifyLimit(ctx, {
          agentId: entry?.agentId || task.agentId,
          limitKind: entry?.limitKind || 'usage',
          until: entry?.until || null,
          episodeAt: entry?.at ?? null,
          replyToMsgId: task.userMsgId || null,
          actor: owner,
        });
      }
      return { queued: true, taskId: task.id, limit: true };
    }
    return { queued: false, taskId: task.id };
  };

  const ctxObj = setup(t, {
    state, privacy, save, handoffLeader, activeJobs, enqueueTask,
    formatReset: null, // exercise default lazy import of src/quota-owner-time.mjs
  });
  apiRef = ctxObj.api;
  stateRef = ctxObj.state;
  const { api, s, sent, logs, leaderCtx } = ctxObj;
  await api.command({ chatId: forum, threadId: 1, projectKey: 'app', agentId: 'claude' }, '/orchestrator', 'on', true);
  const ctx = leaderCtx();
  const baseSent = sent.length;

  // 1. Background continuation parks leader in limitHeld (silent).
  const bgCont = {
    id: seq++, jobKey: 'orchestra:leader', chatId: ctx.chatId, threadId: ctx.threadId,
    projectKey: '_root', agentId: 'claude', prompt: 'Continue after limit',
    quotaContinuation: true,
    orchestra: { generation: s.generation, leader: true, automatic: true, from: 'worker-1' },
  };
  limitHeld.set('orchestra:leader', bgCont);
  state.jobs['orchestra:leader'] = { active: bgCont, queued: [] };
  holdEntry(state, bgCont, { convId: 'lead-1', until, limitKind: 'five_hour', source: 'event', kind: 'resume', project: '_root', now: Date.UTC(2026, 11, 17, 12, 0) });

  // 2. Owner sends two incoming messages -> queued and folded; ONE notice using real formatOwnerReset (UTC+3 default).
  await enqueueTask(ctx, { prompt: 'status update?', displayTitle: 'status update?', userMsgId: 601 });
  await enqueueTask(ctx, { prompt: 'also check deploy', displayTitle: 'also check deploy', userMsgId: 602 });
  // Also enqueue a waiting task carrying a sealed sourceProject (must NOT cross to cloud codex).
  queues.get('orchestra:leader').push({
    id: seq++, jobKey: 'orchestra:leader', chatId: ctx.chatId, threadId: ctx.threadId,
    projectKey: '_root', agentId: 'claude', prompt: 'sealed note',
    orchestra: { generation: s.generation, leader: true, automatic: true, from: 'w-secret', sourceProject: 'secret' },
  });
  state.jobs['orchestra:leader'].queued = [...queues.get('orchestra:leader')];

  assert.equal(sent.length, baseSent + 1, 'single anti-spam notice for owner burst');
  const notice = sent.at(-1);
  const expectedReset = quotaTime.formatOwnerReset(until);
  assert.ok(expectedReset, 'real formatOwnerReset returned a string');
  assert.ok(notice.text.includes(expectedReset), `notice should contain "${expectedReset}", got: ${notice.text}`);

  // 3. Owner clicks provider button -> picks codex -> save fails -> safe chat reply & full rollback!
  const prevGen = s.generation;
  await api.callback(ctx, 'orch:agents', () => assert.fail('must not overwrite notice'), owner, notice.message_id);
  const picker1 = sent.at(-1);
  const codexBtn1 = buttonsOf(picker1).find((b) => b.text === 'codex');
  failSave = true;
  let failView = null;
  await api.callback(ctx, codexBtn1.callback_data, (p) => { failView = p; }, owner, picker1.message_id);
  assert.match(failView.text, /Could not switch the leader and save state/);
  assert.doesNotMatch(failView.text, /ENOSPC|\/var\/private|FAKE_X/);
  assert.equal(logs.at(-1)?.event, 'orchestra.agent.switch');
  assert.equal(s.agent, 'claude', 'agent rolled back on save error');
  assert.equal(s.generation, prevGen, 'generation rolled back on save error');
  assert.equal(limitHeld.has('orchestra:leader'), true, 'limit hold preserved on save error');
  assert.equal(queues.get('orchestra:leader').length, 2, 'waiting queue preserved on save error');
  assert.equal(started.length, 0, 'nothing started on save error');

  // 4. Owner retries via button when save succeeds -> waiting owner message preserved and started on codex!
  failSave = false;
  await api.callback(ctx, 'orch:agents', () => assert.fail('must not overwrite notice'), owner, notice.message_id);
  const picker2 = sent.at(-1);
  const codexBtn2 = buttonsOf(picker2).find((b) => b.text === 'codex');
  let okView = null;
  await api.callback(ctx, codexBtn2.callback_data, (p) => { okView = p; }, owner, picker2.message_id);
  assert.equal(s.agent, 'codex');
  assert.notEqual(s.generation, prevGen);
  assert.equal(limitHeld.has('orchestra:leader'), false, 'limit hold released on compatible switch');
  assert.equal(limitStore(state).entries['orchestra:leader'], undefined);
  assert.match(okView.text, /Orchestrator on · codex/);
  assert.equal(started.length, 1, 'preserved waiting owner message starts on new provider without repeating parked continuation');
  assert.equal(started[0].agentId, 'codex');
  assert.equal(started[0].explicitConvId, null);
  assert.equal(started[0].orchestra.generation, s.generation);
  assert.equal(started[0].prompt, 'status update?\nalso check deploy');
  assert.equal(queues.get('orchestra:leader')?.length || 0, 0, 'sealed-project waiting message filtered out on cloud switch');
});

