import { createHash, randomBytes } from 'node:crypto';
import { t } from '../i18n.mjs';
import { prettyModel, aliasTarget } from '../bot/status-view.mjs';
import { createMemory } from './memory-core.mjs';
import { createScheduler } from './orchestra-scheduler.mjs';
import { createOrchestra } from './orchestra.mjs';
import { createMetricsJournal } from './metrics-journal.mjs';
import { safeReason } from './orchestra-approvals.mjs';
import { git as safeGit } from '../agents/safe-git.mjs';
import { sharedCommits } from './feed.mjs';
import { deliverCard } from './approval-card.mjs';
import { inDefaultBranch } from './work-marks.mjs';
import { createApprovalDigest } from './approval-digest.mjs';
import { createTickets, loadTicketConfig } from './tickets.mjs';
import { join } from 'node:path';
import { createTopicWorktree, diskLowText, diskRoom, registeredWorktree, worktreeList } from '../agents/git-workspaces.mjs';
import { cleanBranch } from './result-critic.mjs';
import { CODEX_CODE_MODEL, codexLaunchDefaults } from '../agents/agents.mjs';
import { turnEffort } from '../voice/voice-turn.mjs';
import { relayTitle } from '../miniapp/session-list.mjs';
import { openPrivacy } from '../private/privacy.mjs';
import { migrateLeaderQueue } from './leader-switch.mjs';
import { sameSeat } from './leader-account.mjs';
import { inForce } from './mandate.mjs';
import { safeHtml } from '../bot/telegram-html.mjs';
import { quotaHeldUntil } from '../bot/quota-pause.mjs';
import { createShiftPage } from './shift-page.mjs';
import { dropPictures, loadPicture } from './shift-pictures.mjs';
import { waitingEntries } from '../bot/limit-queue.mjs';
import { clampLines, digestLines, goalLines, logLines, proposalPage, statusLines } from './autonomy-view.mjs';

let ownerResetLoader = null;
async function defaultFormatOwnerReset(epochMs) {
  if (!ownerResetLoader) {
    ownerResetLoader = import('../quota-owner-time.mjs')
      .then(m => (typeof m?.formatOwnerReset === 'function' ? m.formatOwnerReset : null))
      .catch(err => {
        if (err?.code === 'ERR_MODULE_NOT_FOUND') return null;
        ownerResetLoader = null;
        throw err;
      });
  }
  const fn = await ownerResetLoader;
  return fn ? fn(epochMs) : null;
}

// Translate a stable session address back into the bot's existing job/queue model.
export function connectOrchestra({ ticketEnv = process.env, state, dir, owner, posts, notifyVoice, deliverChallenge, voiceQueue, save, getCtx, getJobKey, getProjectDir,
  registry, trusted, client = false, listProjects, activeJobs, enqueueTask, stopJob, handoffLeader = null, createProjectTopic, topicDeepLink, tgSend, editApproval, stripApproval = null, cardSleep = undefined, editLimitNotice = null, now, voiceButton = () => null, usage = null, metrics = null, inactiveHours = 12,
  formatReset = defaultFormatOwnerReset, providerLimited = () => false, accounts = null, limitCooldownMs = 5 * 60_000, sleepingTasks = undefined,
  hostSlots = undefined, isolate = null, uploadPhoto = null, shiftHealth = undefined, restoreWorkdir = async () => {}, content = null, codeModelOnly = () => false, workspaceRoom = diskRoom, privacy = openPrivacy, log = entry => console.error(JSON.stringify(entry)) }) {
  // A large project takes minutes to copy, and the leader must not wait for it (nor for the copies of other tasks before it):
  // the task is accepted at once and makes its own worktree when it starts. Background and ticket runs need the folder first.
  const laterWorktree = isolate ? () => false : base => worktreeList(base).length > 0;
  isolate ||= (base, project, text) => createTopicWorktree(base, null, project, { text });
  const memory = createMemory(dir);
  const metricsJournal = !client && metrics ? createMetricsJournal({ memory, metrics, now }) : null;
  const scheduler = createScheduler(dir);
  const agents = () => registry.list().filter(a => a.resolvedBin && (trusted || a.id !== 'vast')).map(a => a.id);
  // Models a CLI reports for this host/account (cached; empty until the first fetch finishes).
  const modelsOf = entry => { try { return (entry?.resolvedBin && entry.listModels?.(entry.resolvedBin)) || []; } catch { return []; } };
  // Short alias -> the first listed model whose id ends in "-<alias>". CLIs list models newest/priority first.
  const aliasOf = (entry, alias) => {
    const a = String(alias).toLowerCase();
    return modelsOf(entry).find(m => m.id.toLowerCase() === a)?.id || modelsOf(entry).find(m => m.id.toLowerCase().endsWith(`-${a}`))?.id;
  };
  const resolveModel = (agent, model) => (aliasOf(registry.getExact?.(agent), model) || model);
  // A precise reason for the orchestrator instead of a bare "agent unavailable".
  function explainAgent(id) {
    const ready = agents();
    const list = t('Available: {list}.', { list: ready.join(', ') || t('none') });
    const entry = registry.getExact?.(id);
    if (!entry) {
      for (const a of registry.list().filter(x => ready.includes(x.id))) {
        const model = id && aliasOf(a, id);
        if (model) return t('"{id}" is not an agent but a {agent} model. Delegate like this: agent:"{agent}", model:"{model}". {list}', { id, agent: a.id, model, list });
      }
      return t('Agent "{id}" is not registered in the bot (not in the registry or agents.custom.json). {list}', { id, list });
    }
    if (!entry.resolvedBin) return t('Agent "{id}" is not installed on the host: binary {bin} was not found in PATH ({hint}). {list}', { id, bin: String(entry.bin).split('/').pop(), hint: entry.installHint, list });
    if (id === 'vast' && !trusted) return t('The vast agent is available only to the instance owner. {list}', { list });
    return t('Agent "{id}" is unavailable. {list}', { id, list });
  }
  const leadKey = 'orchestra:leader';
  // Each live call gets its own lane and CLI session: voice never waits behind
  // the leader's text or background queue and never writes to the leader convId.
  const callPrefix = 'orchestra:call:';
  const endedCalls = new Set();
  // Call -> CLI session. Persisted: a restart must not turn the next phrase of a live call into a first one.
  const callMap = () => s.callSessions ||= {};
  const callSessions = {
    get: id => callMap()[id],
    set(id, conv) { const m = callMap(); delete m[id]; m[id] = conv; for (const k of Object.keys(m).slice(0, -64)) delete m[k]; },
    delete(id) { delete callMap()[id]; },
    clear() { s.callSessions = {}; },
  };
  // What the night shift needs to know about the running sessions: how many of its own work now (the owner's other
  // sessions are not its work, and one that waits for the reset of its limit does not work), and their last sign of life.
  const shiftHost = {
    load() {
      const waiting = new Map(waitingEntries(state).map(e => [e.jobKey, e])), at = (now ?? Date.now)();
      const shift = s.shift?.id;
      return {
        working: Object.entries(state.jobs).filter(([key, { active }]) => shift && active?.orchestra?.shift === shift && !(waiting.get(key)?.until > at)).length,
        runs: [...activeJobs.values()].filter(j => j.task?.orchestra?.backlogRun && !j.stopped && !j.finishing && !j.limitAt) // at the limit: its own wait watches it
          .map(j => ({ runId: j.task.orchestra.backlogRun, heardAt: j.heardAt ?? j.startedAt, pid: j.child?.pid, remote: Boolean(j.remote) })),
      };
    },
    stopRun(runId) { for (const [key, j] of activeJobs) if (j.task?.orchestra?.backlogRun === runId) stopJob(key, false); },
    closing: runId => [...activeJobs.values()].some(j => j.task?.orchestra?.backlogRun === runId),
    ...(shiftHealth ? { hold: shiftHealth } : {}),
    async pictures(x) {
      for (const p of x.pictures) {
        const bytes = uploadPhoto && loadPicture(dir, x.id, p.name);
        if (bytes) await uploadPhoto({ chatId: s.chatId, threadId: s.threadId }, { name: p.name, bytes, photo: true, caption: `${p.project} · ${p.title}` })
          .catch(error => log({ event: 'orchestra.shift.picture', error: safeReason(error) }));
      }
      dropPictures(dir, x.id);
      x.pictures = [];
      save();
    },
  };
  // The titles of the standing project topics, also names of their projects; a title made from a task is not one.
  const topicNames = () => Object.values(state.contexts || {}).filter(c => c.projectKey && c.projectKey !== '_root' && !c.isTemp && !c.closed && !c.deleted && c.title && !c.title.includes('\u00b7'))
    .map(c => ({ key: c.projectKey, name: c.title.replace(/^[^\p{L}\p{N}_]+/u, '') }));
  const bus = createOrchestra({ codeModelOnly, shiftHost, content, state, dir, owner, posts, notifyVoice, voiceQueue, now, notifyApproval, updateCard, deliverChallenge, save, memory, scheduler, sessions, agents, explainAgent, resolveModel, projects:listProjects, accounts, getProjectDir, submit, liveWatches, sleepingTasks, privacy, usage,
    feedHost: { headOf, shared, send: uploadPhoto || tgSend ? sendFeed : null },
    notifyDelegation, commitExists, inspectBranch, mergedCommit, showApprovals: () => digest.sendDigest('asked'), topicNames,
    diskLow: () => { const room = workspaceRoom(); return room.ok ? null : diskLowText(room); },
    providerLimited: (id, at) => quotaHeldUntil(state, id, at) > 0 || providerLimited(id, at), leaderIdle: () => !jobBusy(leadKey), notifyAutonomy, notifyRuling: (ruling, where) => notifyRuling(ruling, where), notifyDigest,
    // One morning message: track D's approvals list rides on the autonomy digest (the digest object is created below).
    hostSlots, // heavy slots on other hosts
    morningSection: { open: () => digest.openSection(), bind: (id, host) => digest.bindSection(id, host), drop: id => digest.dropSection(id) },
    metrics: client ? null : metrics, metricsJournal, inactiveHours, notifyMetrics: text => tgSend(owner, 0, text),
    stop: d => Boolean(d.running && d.jobKey && stopJob(d.jobKey, false)) });
  const s = state.orchestra;
  const digest = createApprovalDigest({ s, owner, approvals: bus.approvals, now: now ?? Date.now, save, send: tgSend, edit: editApproval,
    updateCard, moveCard, enabled: () => bus.enabled() && connected(), log,
    morningPending: () => bus.autonomy.morningPending(),
    hostCard: id => { const a = bus.approvals.get(id); return a ? updateCard(a) : null; },
    extra: () => tickets.side() });
  // Ticket sources live outside the repo (data/tickets.json or ORBIT_TICKETS_FILE); re-read at most once a minute.
  const ticketFile = process.env.ORBIT_TICKETS_FILE || join(dir || 'data', 'tickets.json');
  let ticketConfig = null, ticketConfigAt = 0;
  const ticketSources = () => {
    const at = Date.now();
    if (!ticketConfig || at - ticketConfigAt > 60_000) { ticketConfigAt = at; ticketConfig = { sources: [] }; ticketConfig = loadTicketConfig(ticketFile); }
    return ticketConfig;
  };
  const tickets = createTickets({ s, owner, now: now ?? Date.now, save, dispatch: (dest, text, meta) => bus.dispatch(dest, text, meta), scopes: bus.scopes,
    send: tgSend, edit: editApproval, enabled: () => !client && bus.enabled() && connected(), agents, config: ticketSources, env: ticketEnv, log });
  bus.setTicketSink(result => tickets.finished(result));
  // The orchestrator tick plus the approval lifecycle: expired cards lose their buttons, the digest goes out on time.
  async function tick(running) {
    await bus.tick(running);
    if (!bus.enabled()) return;
    await bus.approvals.sweep().catch(error => log({ event: 'orchestra.approval.sweep', error: safeReason(error) }));
    await digest.tick().catch(error => log({ event: 'orchestra.digest.tick', error: safeReason(error) }));
    await tickets.tick().catch(error => log({ event: 'orchestra.tickets.tick', error: safeReason(error) }));
  }
  async function decideDigest(id, actor = owner, method = 'miniapp') {
    if (!bus.enabled() || !connected()) throw Object.assign(new Error(t('Orchestration is off or has changed.')), { status: 409 });
    return digest.decideAll(id, actor, method);
  }
  const here = ctx => ctx.chatId === s.chatId && ctx.threadId === s.threadId;
  const topicAt = (chat, thread) => state.contexts[`${chat}:${thread}`];
  const open = c => c && c.threadId > 1 && !c.closed && !c.deleted;
  const leaderId = id => Boolean(id && (id === s.convId || s.leaderIds?.includes(id)));
  const current = task => !task.orchestra || inForce(s, task.orchestra);
  // Delegated tasks the bot still has: running, waiting, paused by a limit or stopping (the result is on its way).
  function liveWatches() {
    const tasks = [...Object.values(state.jobs).flatMap(job => [job.active, job.steer, ...(job.queued || [])]), ...[...activeJobs.values()].map(job => job.task)];
    return new Set(tasks.map(task => task?.orchestra?.watchId).filter(Boolean));
  }

  function checkLocation(chatId, threadId) {
    if (chatId !== s.chatId && chatId !== owner) throw Error(t('The session is in another chat.'));
    if (!threadId) return;
    const topic = topicAt(chatId, threadId);
    if (!topic || topic.deleted) throw Error(t('The topic was deleted. To restore it: /orchestrator on.'));
    if (!open(topic)) throw Error(t('The topic is closed. To restore it: /orchestrator on.'));
  }

  function sessions() {
    const out = new Map();
    const blocked = new Set();
    const visible = new Set(['_root', ...listProjects()]);
    const available = new Set(agents());
    function add(id, project, agent, fields) {
      if (!id || id === 'orchestrator' || leaderId(id) || !visible.has(project) || !available.has(agent)) return;
      const old = out.get(id);
      // A bare conversation ID must never combine one project's identity with another's queue.
      if (old && (old.project !== project || old.agent !== agent)) return blocked.add(id);
      out.set(id, { id, project, agent, running:false, ...old, ...fields });
    }
    for (const [key, history] of Object.entries(state.history)) {
      const split = key.lastIndexOf(':');
      for (const item of history) add(item.id, key.slice(0,split), key.slice(split+1), { title:item.title, workdir:item.workdir, updatedAt:item.updatedAt });
    }
    for (const c of Object.values(state.contexts)) {
      if (c.chatId !== s.chatId || !c.convId || here(c)) continue;
      if (!open(c)) {
        blocked.add(c.convId);
        continue;
      }
      add(c.convId, c.projectKey, c.agentId, { ctx:c, workdir:c.workdir || out.get(c.convId)?.workdir || getProjectDir(c.projectKey), model:c.models?.[c.agentId], effort:c.efforts?.[c.agentId] });
    }
    for (const [key, job] of Object.entries(state.jobs)) {
      if (key === leadKey) continue;
      const live = activeJobs.get(key);
      const queued = job.queued || [];
      for (const task of [job.active, ...queued]) {
        if (!task || task.orchestra?.leader) continue;
        const running = task === job.active;
        const id = (running && live?.convId) || task.explicitConvId || task.orchestra?.target || `new:${task.id}`;
        if (!current(task) || (task.chatId !== owner && task.chatId !== s.chatId) ||
            (task.threadId && !open(topicAt(task.chatId, task.threadId)))) {
          blocked.add(id);
          continue;
        }
        const previous = out.get(id);
        if (previous?.jobKey && previous.jobKey !== key) blocked.add(id);
        if (previous?.running) continue;
        add(id, task.projectKey, task.agentId, {
          running, jobKey:key, queued:queued.length, action:running ? live?.latestAction : undefined,
          title:task.displayTitle?.slice(0,80) || previous?.title, workdir:task.workdir,
          chatId:task.chatId, threadId:task.threadId,
          ...(task.orchestra?.model ? { model:task.orchestra.model } : {}), ...(task.orchestra?.effort ? { effort:task.orchestra.effort } : {}),
        });
      }
    }
    return [...out.values()].filter(x => !blocked.has(x.id)).sort((a,b) => Number(b.running)-Number(a.running));
  }

  function checkQueue(key) {
    if (activeJobs.get(key)?.stopped) throw Error(t('The task is being stopped. Try again later.'));
    if (state.jobs[key]?.queued?.length >= 12) throw Error(t('The queue is full.'));
  }

  function workspaceBusy(key, workdir) {
    for (const [other, live] of activeJobs) {
      if (other !== key && !live.task?.orchestra?.leader && live.cwd === workdir) return true;
    }
    // runTaskBody persists starting jobs before registering the child process.
    return Object.entries(state.jobs).some(([other, { active }]) =>
      other !== key && !activeJobs.has(other) && active && !active.orchestra?.leader && !active.needsWorktree && active.workdir === workdir);
  }

  // A live or waiting task on this queue address: a new task would stand in line behind it.
  function jobBusy(key) {
    const job = state.jobs[key];
    return Boolean(activeJobs.get(key) || job?.active || job?.queued?.length);
  }

  function workerTopic(dest) {
    // Preserve the actual queue address and exact session bindings. Never
    // use the leader topic as a catch-all for history or new delegations.
    if (dest.jobKey && !here(dest)) return dest;
    if (dest.ctx && !here(dest.ctx)) return dest.ctx;
    const topics = Object.values(state.contexts).filter(c => c.chatId === s.chatId &&
      !here(c) && open(c) && !c.isTemp && c.projectKey === dest.project);
    const matches = topics.filter(c => c.agentId === dest.agent);
    if (matches.length === 1) return matches[0];
    if (topics.length === 1) return topics[0];
    if (topics.length) return matches[0] || topics[0];
    return null;
  }

  // A project without a topic gets one in the orchestrator forum, so replies never silently land in the private chat.
  // The private chat is used only when the orchestrator itself lives there.
  const creating = new Map();
  async function workerTopicOrCreate(dest) {
    const found = workerTopic(dest);
    if (found) return found;
    if (!(s.chatId < 0)) return { chatId: owner, threadId: 0 };
    const project = dest.project;
    let pending = creating.get(project);
    if (!pending) {
      pending = (async () => {
        try {
          const made = await createProjectTopic(s.chatId, project, '', { agentId: dest.agent, silent: true });
          if (!(made?.threadId > 1)) throw Error(t('Telegram returned no topic id'));
          return made;
        } catch (error) {
          log({ event: 'orchestra.topic.error', project, error: safeReason(error) });
          throw Error(t('Could not create a topic for project {project} in the orchestrator forum: {reason}. Fix the bot rights (manage topics) or create the topic by hand.', { project, reason: safeReason(error) }));
        }
      })().finally(() => creating.delete(project));
      creating.set(project, pending);
    }
    const made = await pending;
    return topicAt(s.chatId, made.threadId) || made;
  }

  // A refusal before the queue accepted anything is marked: the task certainly does not run.
  async function submit(dest, text, meta) {
    const entry = { queued: false };
    try { return await submitTask(dest, text, meta, entry); }
    catch (error) {
      if (!entry.queued && error && typeof error === 'object') error.notQueued = true;
      throw error;
    }
  }
  async function submitTask(dest, text, meta, entry) {
    checkLocation(s.chatId, s.threadId);
    if (meta.deliveryId && Object.values(state.jobs).some(j => [j.active,...(j.queued || [])].some(t => t && current(t) && t.orchestra?.deliveryId === meta.deliveryId))) return { queued:true };
    const lane = meta.leader && meta.voice && meta.callId && !meta.meeting && !meta.automatic &&
      !meta.from && !meta.workerNotice && !meta.shortcutId && !meta.deliveryId && !meta.ownerApproval;
    if (lane) {
      if (endedCalls.has(meta.callId)) throw Error(t('The call has ended.'));
      meta = { ...meta, callLane:true };
      // A retried request is one instruction, not two.
      if (meta.requestId && Object.entries(state.jobs).some(([k,j]) => k.startsWith(callPrefix) &&
          [j.active,...(j.queued || [])].some(t => t?.orchestra?.requestId === meta.requestId))) return { queued:true, duplicate:true };
    }
    let conv = lane ? null : meta.leader ? s.convId : dest.id?.startsWith('new:') ? null : dest.id;
    const topic = meta.leader ? s : await workerTopicOrCreate(dest);
    const delivery = topic.threadId ? topicDeepLink(topic.chatId, topic.threadId) || t('Topic #{id}', { id: topic.threadId })
      : topic.chatId === owner ? t('Private chat with the bot') : t('General topic');
    if (topic !== s) checkLocation(topic.chatId, topic.threadId);
    const ctx = getCtx(topic.chatId, topic.threadId);
    if (meta.voiceWorker && (registry.getExact?.(dest.agent)?.claudeFramework ||
        /claude|sonnet|haiku|opus|fable/i.test(meta.model || ctx.models?.[dest.agent] || ''))) {
      throw Error(t('This session needs a different executor.'));
    }
    if (client && meta.leader) dest = { ...dest, project:meta.returnProject ?? ctx.projectKey };
    let workdir = dest.workdir || getProjectDir(dest.project);
    let key = lane ? callPrefix + meta.callId : meta.leader ? leadKey : dest.jobKey || (dest.ctx ? getJobKey(ctx) : `orchestra:${conv || dest.project + ':' + dest.agent}`);
    checkQueue(key);
    // Parallel by default: a new task for a busy session starts its own session in its own git
    // worktree instead of waiting in that session's queue. Only an explicit continuation
    // (send sets continueSession: same context), the replies that return to a session and owner-approved
    // operations bound to a concrete session id keep the queue; an approved delegate (no id) goes parallel.
    const boundApproval = meta.ownerApproval && dest.id && !dest.id.startsWith('new:');
    const parallel = meta.automatic && !meta.leader && !meta.continueSession && !boundApproval && jobBusy(key);
    let target = dest.id, parallelSession = false, diskWait = null, later = false;
    if (meta.backlogRun) {
      if (!current({orchestra:meta}) || !bus.autonomy.on()) throw Error('Background work was paused or reconfigured.');
      const base = getProjectDir(dest.project);
      if (dest.id) {
        await restoreWorkdir(base, workdir);
        if (jobBusy(key) || workspaceBusy(key, workdir) || !registeredWorktree(base, workdir) || workdir === registeredWorktree(base, base)) {
          throw Error('Backlog continuation needs an idle session in its own worktree.');
        }
      } else {
        workdir = await isolate(base, dest.project, text);
        if (!workdir) throw Error('Backlog execution requires an isolated Git worktree.');
        key = `orchestra:${dest.project}:${dest.agent}:wt:${randomBytes(6).toString('hex')}`;
      }
      const initial = await cleanBranch(workdir);
      if (!initial || !current({orchestra:meta}) || !bus.autonomy.on() || bus.approvals.holder(dest) || (dest.id && (jobBusy(key) || workspaceBusy(key, workdir)))) {
        throw Error('The backlog workspace is not available or its branch is not clean.');
      }
      // The copy may take minutes: the owner may have ended the shift meanwhile.
      if (meta.shift && !(bus.autonomy.shift.active() && bus.autonomy.shift.id() === meta.shift)) throw Error('The night shift is over.');
      meta = { ...meta, backlogBase: initial.head, backlogBranch: initial.branch };
    } else if (meta.ticket) {
      // Ticket triage always runs in a fresh worktree: a fix lands on its own branch, never in the project folder.
      workdir = await isolate(getProjectDir(dest.project), dest.project, text);
      if (!workdir) throw Error('Ticket triage requires an isolated Git worktree.');
      key = `orchestra:${dest.project}:${dest.agent}:wt:${randomBytes(6).toString('hex')}`;
      conv = null;
      target = null;
      const initial = await cleanBranch(workdir);
      if (!initial) throw Error('The ticket workspace branch is not clean.');
      meta = { ...meta, ticket: { ...meta.ticket, base: initial.head, branch: initial.branch } };
    } else if (meta.automatic && !meta.leader && (parallel || workspaceBusy(key, workdir))) {
      // The new task may run beside the busy one in its own git worktree.
      let isolated = null;
      if (parallel || (!conv && !dest.jobKey && !dest.ctx && !dest.workdir)) {
        const source = parallel ? getProjectDir(dest.project) : workdir;
        try {
          later = laterWorktree(source);
          const room = later ? workspaceRoom() : null;
          if (room && !room.ok) diskWait = diskLowText(room);
          if (!later) isolated = await isolate(source, dest.project, text);
        } catch (error) {
          log({event:'orchestra.worktree.error', project:dest.project, error:safeReason(error)});
          // No room for a new worktree: the task is accepted and creates its worktree itself once space is freed.
          if (error?.code === 'DISK_LOW') diskWait = error.message;
        }
      }
      if (isolated || diskWait || later) {
        workdir = isolated || (parallel ? getProjectDir(dest.project) : workdir);
        key = `orchestra:${dest.project}:${dest.agent}:wt:${randomBytes(6).toString('hex')}`;
        // A fresh session in its own folder, not a continuation of the busy one.
        conv = null;
        target = null;
        parallelSession = parallel;
        log({event:'orchestra.worktree', project:dest.project, workdir, parallel, ...(later ? { later } : {})});
      } else if (!parallel || workspaceBusy(key, workdir)) {
        throw Object.assign(Error(t('The folder is busy with another agent. Wait for it to finish or pick a session in another worktree.')), {code:'WORKSPACE_BUSY'});
      }
      // Not a git project and the folder is free: keep the old behaviour and wait in the queue.
    }
    const { media, ...route } = meta;
    entry.queued = true;
    const result = await enqueueTask(ctx, {
      prompt:text, displayTitle:meta.automatic ? relayTitle(meta.from || t('Orchestrator'), text) : text.slice(0,100),
      jobKeyOverride:key, explicitConvId:conv, projectKeyOverride:dest.project, agentIdOverride:dest.agent,
      workdirOverride:workdir, preserveMainConv:true, quiet:true, ...(diskWait || later ? { needsWorktree:true } : {}),
      ...(media && { ...media, attachments:true }),
      orchestra:{ ...route, target, delivery },
    });
    // Tell the leader the task went to a new parallel session, not the busy one it addressed.
    const waits = diskWait && result && !result.rejected;
    const out = !parallelSession && !waits ? result : { ...result, ...(parallelSession ? { newSession:true, parallel:true } : {}),
      ...(waits ? { queued:true, reason:'disk_space', note:t('{reason} The task is queued and will start by itself when space is freed.', { reason:diskWait }) } : {}) };
    return meta.from === 'orchestrator' ? { ...out, delivery, ...(meta.backlogBranch ? { branch:meta.backlogBranch } : {}) } : out;
  }

  function initLeader(meta, id) {
    if (!bus.enabled() || !meta?.leader || !id || meta.generation !== s.generation) return;
    // A background turn in a fork of the leader session (bus.forkTurn) must not take over the leader id.
    if (meta.forkTurn) {
      s.leaderIds = [...new Set([...(s.leaderIds || []), id])].slice(-100);
      save();
      return;
    }
    if (meta.callLane) {
      if (!endedCalls.has(meta.callId)) {
        callSessions.set(meta.callId, id);
        save();
      }
      return;
    }
    // Started before the leader moved to another account: the old session must not come back.
    if (!sameSeat(s, meta)) return;
    s.convId = id;
    s.leaderIds = [...new Set([...(s.leaderIds || []), id])].slice(-100);
    save();
  }

  async function finish(task, convId, answer, ok, outcome, extra) {
    // persistJob copies the queue array, but shares its task objects with the live queue.
    // Bind every waiting message, not just the first one shifted by runTaskBody.
    const pending = `new:${task.id}`;
    for (const next of state.jobs[task.jobKey]?.queued || []) {
      if (next.orchestra?.target !== pending) continue;
      if (convId) next.explicitConvId = convId;
      else Object.assign(next.orchestra, { generation: null, mandate: null, dropReason: 'route' }); // never start an unrelated session
    }
    // A call lane keeps its session every turn, also when the CLI reuses the leader's id.
    if (task.orchestra?.leader && convId && (task.orchestra.callLane || !s.leaderIds?.includes(convId))) initLeader(task.orchestra, convId);
    return bus.finish(task, convId, answer, ok, outcome, extra);
  }

  function prepare(ctx, data) {
    if (data.orchestra) return data;
    const id = data.explicitConvId;
    const reply = data.jobKeyOverride === leadKey || leaderId(id);
    if (reply && (!bus.enabled() || !here(ctx) || (id && id !== s.convId))) throw Error(t('This orchestrator dialog is no longer active.'));
    if (!reply && (!bus.enabled() || !here(ctx) || !ctx.isTopic || data.jobKeyOverride || id || data.parallelInTopic || data.projectKeyOverride || data.agentIdOverride)) return data;
    checkLocation(ctx.chatId, ctx.threadId);
    checkQueue(leadKey);
    if (!agents().includes(s.agent)) throw Error(t('The orchestrator agent is unavailable.'));
    const project = client ? data.projectKeyOverride || ctx.projectKey : '_root';
    return { ...data, orchestra:{ generation:s.generation, leader:true, target:'orchestrator' },
      jobKeyOverride:leadKey, projectKeyOverride:project, agentIdOverride:s.agent,
      workdirOverride:getProjectDir(project), explicitConvId:s.convId || null,
      preserveMainConv:true, parallelInTopic:false };
  }

  // The CLI session this leader turn resumes. Voice and text are one dialog, so a call joins the leader's
  // session (also after a restart or on the call's first phrase). The only exception: the leader session is
  // mid-turn (or another call is writing it). Two writers would fork its history, so the call gets a fresh
  // session of its own, seeded with the recent dialog by context(), and never takes over the leader id.
  function resumeId(task) {
    const meta = task.orchestra;
    if (!meta?.leader) return null;
    if (!meta.callLane) return s.convId || null;
    const shared = s.convId || null;
    const own = callSessions.get(meta.callId) || null;
    const writer = () => jobBusy(leadKey) || Object.entries(state.jobs).some(([key, job]) => key !== callPrefix + meta.callId &&
      key.startsWith(callPrefix) && job.active?.orchestra?.sharesLeader);
    const id = own || shared;
    if (id && id === shared && writer()) { meta.forkedLane = true; meta.sharesLeader = false; return null; }
    meta.forkedLane = Boolean(own && own !== shared);
    meta.sharesLeader = Boolean(id && id === shared);
    return id;
  }

  // The CLI no longer has this session: forget it everywhere, so the next turn starts a new one with the dialog tail.
  function forgetSession(dead) {
    if (!dead) return;
    if (s.convId === dead) s.convId = null;
    for (const [id, conv] of Object.entries(callMap())) if (conv === dead) delete callMap()[id];
    save();
  }

  function disable(opts) {
    screens.clear();
    limitNotice = null;
    bus.disable(opts);
    stopJob(leadKey, true);
    for (const key of Object.keys(state.jobs)) if (key.startsWith(callPrefix)) stopJob(key, true);
    callSessions.clear();
  }

  // Hang-up: queued turns never start; a turn already running finishes its tool
  // work silently (nothing is aborted mid-tool) and its session is forgotten.
  function endCall(id) {
    if (!id) return;
    endedCalls.add(id);
    if (endedCalls.size > 128) endedCalls.delete(endedCalls.values().next().value);
    callSessions.delete(id);
    save();
    const job = state.jobs[callPrefix + id];
    if (!job) return;
    for (const task of [job.active, ...(job.queued || [])]) if (task?.orchestra) task.orchestra.superseded = true;
    save();
  }

  function configure(location) {
    if (!agents().includes(location.agent)) throw Error(t('The orchestrator agent is unavailable.'));
    const sameLocation = here(location);
    const locationChanged = s.enabled && !sameLocation;
    const agentChanged = s.enabled && sameLocation && s.agent !== location.agent;
    const changed = locationChanged || agentChanged;
    const prevGeneration = s.generation;
    const prevAgent = s.agent;
    const prev = {
      enabled: s.enabled, chatId: s.chatId, threadId: s.threadId, agent: s.agent,
      convId: s.convId, generation: s.generation, mandate: s.mandate, mandateEnds: s.mandateEnds, peers: s.peers,
      events: [...(s.events || [])],
      approvals: (s.approvals || []).map(a => a.status),
    };
    const restore = () => {
      Object.assign(s, {
        enabled: prev.enabled, chatId: prev.chatId, threadId: prev.threadId, agent: prev.agent,
        convId: prev.convId, generation: prev.generation, mandate: prev.mandate, mandateEnds: prev.mandateEnds, peers: prev.peers, events: prev.events,
      });
      if (s.approvals) prev.approvals.forEach((status, i) => { if (s.approvals[i]) s.approvals[i].status = status; });
    };
    try {
      if (locationChanged) s.peers = 'off';
      bus.configure(location, { deferSave: agentChanged });
      if (agentChanged) {
        if (handoffLeader) {
          handoffLeader({
            leadKey, fromAgent: prevAgent, toAgent: s.agent,
            fromGeneration: prevGeneration, toGeneration: s.generation,
            chatId: s.chatId, threadId: s.threadId,
          });
        } else {
          const prevJob = state.jobs[leadKey];
          const hadLimit = Boolean(state.limitQueue?.entries && Object.hasOwn(state.limitQueue.entries, leadKey));
          const prevLimit = hadLimit ? state.limitQueue.entries[leadKey] : undefined;
          const migrated = migrateLeaderQueue(prevJob?.queued || [], {
            fromAgent: prevAgent, toAgent: s.agent,
            fromGeneration: prevGeneration, toGeneration: s.generation,
            chatId: s.chatId, threadId: s.threadId, privacy,
          });
          if (migrated.length) state.jobs[leadKey] = { active: null, queued: migrated };
          else delete state.jobs[leadKey];
          if (hadLimit) delete state.limitQueue.entries[leadKey];
          try { save(); } catch (error) {
            if (prevJob !== undefined) state.jobs[leadKey] = prevJob;
            else delete state.jobs[leadKey];
            if (hadLimit) state.limitQueue.entries[leadKey] = prevLimit;
            throw error;
          }
          stopJob(leadKey, false);
        }
      }
    } catch (error) {
      restore();
      throw error;
    }
    if (prevGeneration !== s.generation) screens.clear();
    if (locationChanged) stopJob(leadKey, true);
    if (changed) {
      for (const key of Object.keys(state.jobs)) if (key.startsWith(callPrefix)) stopJob(key, true);
      callSessions.clear();
    }
  }

  function location() {
    if (!s.threadId) return t('private chat');
    const c = topicAt(s.chatId, s.threadId);
    if (!open(c)) return `${c?.closed ? t('topic closed') : t('topic deleted')} — /orchestrator on`;
    return topicDeepLink(s.chatId, s.threadId) || t('topic #{id}', { id: s.threadId });
  }

  // ---------- project card and owner decisions (/card, see src/orchestra/project-card.mjs) ----------
  const cardsOf = () => bus.cards;
  // The notice about a decision is sent by the bot itself and answered whenever the owner gets to it: after a restart,
  // under another leader, after other screens. So these buttons carry what they mean (the action and the decision) instead
  // of pointing at a remembered screen, and the state is checked when they are pressed. A project travels as a short
  // hash: callback_data is limited to 64 bytes.
  const CARD_OPS = { card:'p', cardBoard:'b', cardRulings:'l', cardRulingView:'v', cardConfirm:'c', cardReject:'j', cardRevoke:'x', cardRestore:'r' };
  const projectRef = key => key && key !== '*' ? createHash('sha256').update(String(key)).digest('hex').slice(0, 12) : '';
  const projectOf = ref => (ref && listProjects().find(key => projectRef(key) === ref)) || null;
  function cardButton(text, action, value) {
    const args = action === 'cardBoard' ? [] : ['card', 'cardRulings'].includes(action) ? [projectRef(value)] : [value.id, projectRef(value.project)];
    return { text, callback_data:['orch', 'k', CARD_OPS[action], ...args].join(':') };
  }
  function cardPress(ctx, data) {
    const [, , op, first = '', second = ''] = data.split(':');
    const action = Object.keys(CARD_OPS).find(key => CARD_OPS[key] === op);
    if (!action) return null;
    if (['card', 'cardBoard', 'cardRulings'].includes(action)) return cardCallback(ctx, action, projectOf(first));
    return cardCallback(ctx, action, { id:Number(first), project:projectOf(second) });
  }
  async function notifyRuling(ruling, { chatId, threadId, replaced = [], refined = false } = {}) {
    if (chatId == null || !bus.enabled()) return null;
    const button = cardButton;
    const proposed = ruling.state === 'proposed';
    const head = proposed ? t('📝 The orchestrator proposes decision #{id}. It becomes binding only after you confirm it.', { id: ruling.id })
      : refined ? t('✏️ Decision #{id}: the orchestrator added its reading of it.', { id: ruling.id })
      : t('📌 Decision #{id} recorded. Agents get it in their briefs and will not ask about it again.', { id: ruling.id });
    const lines = [head, html(cardsOf().describeRuling(ruling, { long: true }))];
    if (replaced.length) lines.push(t('Replaces: {ids}', { ids: replaced.map(id => `#${id}`).join(', ') }));
    lines.push(t('Undo: /card revoke {id}', { id: ruling.id }));
    const row = [...(proposed ? [button(t('✅ Confirm'), 'cardConfirm', { id: ruling.id })] : []), button(proposed ? t('❌ Reject') : t('❌ Revoke'), proposed ? 'cardReject' : 'cardRevoke', { id: ruling.id }),
      button(t('📋 Card'), ruling.project === '*' ? 'cardBoard' : 'card', ruling.project)];
    return tgSend(chatId, threadId, lines.join('\n'), { parse_mode: 'HTML', reply_markup: { inline_keyboard: [row] }, disable_notification: true }).catch(() => null);
  }
  function cardPage(ctx, project) {
    const button = cardButton;
    const view = cardsOf().view(project);
    if (!view) return boardPage(ctx, t('Unknown project.'));
    const body = view.lines.map(l => `${l.changed ? '🆕 ' : ''}${html(l.text)}`).join('\n') || t('Nothing known yet: no results, approvals, decisions or git data for this project.');
    const known = view.names?.length ? t('Also called: {names}', { names: html(view.names.join(', ')) }) : '';
    const marked = view.lines.some(l => l.changed);
    return payload([t('<b>📋 {project} · card</b>', { project: html(project) }), known, body, marked ? t('🆕 changed since you last looked') : ''].filter(Boolean).join('\n\n'),
      [[button(t('📌 Decisions ({count})', { count: view.rulings }), 'cardRulings', project), button(t('🔄 Refresh'), 'card', project)], [button(t('‹ All projects'), 'cardBoard')]]);
  }
  function boardPage(ctx, notice = '') {
    const button = cardButton;
    const view = cardsOf().boardView();
    const rows = [];
    for (let i = 0; i < view.rows.length; i += 2) rows.push(view.rows.slice(i, i + 2).map(r => button(`${r.changed ? '🆕 ' : ''}${r.project}`, 'card', r.project)));
    rows.push([button(t('📌 Decisions'), 'cardRulings', null)]);
    const lines = view.rows.map(r => `${r.changed ? '🆕 ' : ''}${html(r.text)}`);
    const extra = [view.global ? t('Decisions for all projects: {count}', { count: view.global }) : '',
      view.proposed ? t('Proposed by the orchestrator, waiting for you: {count}', { count: view.proposed }) : '',
      view.recovered ? t('{count} decisions were recovered from the recent dialog. Check them: /card decisions', { count: view.recovered }) : ''].filter(Boolean);
    return payload([notice, t('<b>📋 Projects</b>'), lines.join('\n') || t('No active projects yet.'), ...extra].filter(Boolean).join('\n\n'), rows);
  }
  // The list only opens a decision; changing it takes a second, explicitly labelled press on its own page.
  function rulingsPage(ctx, project = null, notice = '') {
    const button = cardButton;
    const list = cardsOf().rulingsView(project);
    const rows = list.slice(0, 8).map(r => [button(`${r.state === 'proposed' ? '📝' : '📌'} #${r.id} · ${r.label}`, 'cardRulingView', { id: r.id, project })]);
    rows.push([button(project ? t('‹ Card') : t('‹ All projects'), project ? 'card' : 'cardBoard', project)]);
    const title = project ? t('<b>📌 Decisions · {project}</b>', { project: html(project) }) : t('<b>📌 Owner decisions</b>');
    return payload([notice, title, list.map(r => html(r.text)).join('\n\n') || html(t('No decisions yet. Short replies such as “don’t touch it” or “decided” are recorded automatically; /card rule <project|*> <text> adds one by hand.')),
      list.length ? t('Open a decision to confirm, reject or revoke it.') : ''].filter(Boolean).join('\n\n'), rows);
  }
  function rulingPage(ctx, id, project = null, notice = '') {
    const ruling = cardsOf().ruling(id);
    if (!ruling) return rulingsPage(ctx, project, notice || t('Decision not found.'));
    const button = cardButton;
    const value = { id: ruling.id, project };
    const actions = ruling.state === 'proposed' ? [button(t('✅ Confirm'), 'cardConfirm', value), button(t('❌ Reject'), 'cardReject', value)]
      : ruling.state === 'active' ? [button(t('❌ Revoke decision'), 'cardRevoke', value)]
      : ruling.state === 'revoked' ? [button(t('↪️ Restore'), 'cardRestore', value)] : [];
    const lines = [t('<b>Decision #{id}</b>', { id: ruling.id }),
      t('Project: {project}', { project: html(ruling.project === '*' ? t('all projects') : ruling.project) }),
      t('Status: {state}', { state: t(ruling.state) }),
      ruling.subject ? t('Subject: {subject}', { subject: html(ruling.subject) }) : '',
      html(ruling.text),
      ruling.gloss ? `${t("orchestrator's reading")}: ${html(ruling.gloss)}` : ''].filter(Boolean).join('\n');
    return payload([notice, lines].filter(Boolean).join('\n\n'),
      [...(actions.length ? [actions] : []), [button(t('‹ To decisions'), 'cardRulings', project)]]);
  }
  function cardCommand(ctx, arg) {
    const cards = cardsOf();
    const [verb = '', first = '', ...rest] = arg.split(/\s+/).filter(Boolean);
    const text = rest.join(' ');
    const inProject = ctx.isTopic && !here(ctx) && cards.known(ctx.projectKey) ? ctx.projectKey : null;
    if (!verb) return inProject ? cardPage(ctx, inProject) : boardPage(ctx);
    if (verb === 'decisions') return rulingsPage(ctx, first ? (cards.known(first) ? first : null) : inProject);
    if (['revoke', 'restore', 'confirm'].includes(verb)) {
      const result = cards[verb](Number(String(first).replace(/^#/, '')), 'owner');
      return rulingsPage(ctx, null, result.ok ? t('Decision #{id}: {state}.', { id: result.ruling.id, state: t(result.ruling.state) }) : html(result.error));
    }
    if (verb === 'rule') {
      const project = first === '*' ? '*' : first;
      const result = text ? cards.addRuling({ project, kind: 'rule', text, source: 'owner', private: privacy.leaderPrivate(s.agent) || (project !== '*' && privacy.sealed(project)) }) : { ok: false, error: t('Usage: /card rule <project|*> <text>') };
      return rulingsPage(ctx, project === '*' ? null : project, html(result.ok ? t('Recorded: {text}', { text: cards.describeRuling(result.ruling, { long: true }) }) : result.error));
    }
    if (verb === 'set') {
      const [field, ...words] = rest;
      const result = cards.setField(first, field, words.join(' '));
      return result.ok ? cardPage(ctx, first) : boardPage(ctx, html(`${result.error} ${t('Usage: /card set <project> live|next|title|aliases <text> (- clears)')}`));
    }
    return cards.known(verb) ? cardPage(ctx, verb) : boardPage(ctx, t('Unknown project.'));
  }
  function cardCallback(ctx, action, value) {
    const cards = cardsOf();
    if (action === 'card') return value && cards.known(value) ? cardPage(ctx, value) : boardPage(ctx);
    if (action === 'cardBoard') return boardPage(ctx);
    if (action === 'cardRulings') return rulingsPage(ctx, value && cards.known(value) ? value : null);
    const id = Number(value?.id);
    const project = value?.project ?? null;
    if (action === 'cardRulingView') return rulingPage(ctx, id, project);
    // A repeated or late press changes nothing and shows where the decision stands. "Reject" belongs to a proposal and
    // "Revoke" to a decision in force, so an old "Reject" cannot undo a decision confirmed since.
    const [op, from] = { cardConfirm:['confirm', 'proposed'], cardReject:['revoke', 'proposed'], cardRevoke:['revoke', 'active'], cardRestore:['restore', 'revoked'] }[action] || [];
    if (op && cards.ruling(id)?.state === from) cards[op](id, 'owner');
    const ruling = cards.ruling(id);
    return rulingPage(ctx, id, project, ruling ? t('Decision #{id}: {state}.', { id, state: t(ruling.state) }) : '');
  }

  async function notifyAutonomy(rows) {
    if (!bus.enabled() || !bus.autonomy.on() || !connected()) return false;
    const labels = { mismatch: t('evidence mismatch'), missing_run: t('session not found'), dispatch_unconfirmed: t('queue did not confirm') };
    const lines = rows.map(x => `${x.project} · ${x.title.replace(/\s+/g, ' ')} — ${x.status === 'running' ? t('possibly stalled') : labels[x.result?.status] || t('blocked')}`);
    const sent = await tgSend(s.chatId, s.threadId, [t('Backlog items to check:'), ...lines, '/orchestrator autonomy status'].join('\n')).catch(() => null);
    return Boolean(sent?.message_id);
  }

  // A morning digest without ready branches (with branches it rides on the review card, see approvalCard).
  // With a track D section (night.section) the waiting approvals are part of this one message.
  async function notifyDigest(night) {
    if (!bus.enabled() || !(night.day || bus.autonomy.on()) || !connected()) return false;
    const section = night.section ? digest.sectionView(night.section) : null;
    const head = clampLines(digestLines(night, 3800 - (section ? section.text.length + 2 : 0)), 3900 - (section ? section.text.length + 2 : 0)).join('\n');
    const headButtons = [...(night.proposals ? [[{ text: t('💡 Proposals ({count})', { count: night.proposals }), callback_data: 'orch:pp:0' }]] : []),
      ...(night.shift || night.day ? [] : [[{ text: t('⏸ Pause nights'), callback_data: 'orch:np' }]])];
    const sent = await tgSend(s.chatId, s.threadId, [head, section?.text].filter(Boolean).join('\n\n'),
      { parse_mode: 'HTML', reply_markup: { inline_keyboard: [...(section?.buttons || []), ...headButtons] } }).catch(() => null);
    if (sent?.message_id && section) await digest.bindSection(night.section, { chatId: s.chatId, threadId: s.threadId, messageId: sent.message_id, head, headButtons });
    return Boolean(sent?.message_id);
  }

  function status() {
    if (!bus.enabled()) return t('The orchestrator is off. To start it: /orchestrator on.');
    const job = state.jobs[leadKey];
    const delegation = bus.words.statusLine();
    return t(`Orchestrator on · {agent} · {location}
Leader: {state} · queue: {queue} · peers: {peers} · timers: {timers}`, { agent: s.agent, location: location(), state: job?.active ? t('working') : t('idle'), queue: job?.queued?.length || 0, peers: s.peers, timers: scheduler.list().length }) + (delegation ? `\n${delegation}` : '');
  }

  function topicPages() {
    const list = Object.values(state.contexts).filter(c => c.chatId === s.chatId && open(c))
      .sort((a,b) => Number(here(b))-Number(here(a)) || a.threadId-b.threadId);
    if (!list.length) return [t('No active topics in the connected chat.')];
    const counts = new Map();
    for (const job of Object.values(state.jobs)) {
      for (const task of [job.active, ...(job.queued || [])]) {
        if (!task || task.chatId !== s.chatId || !current(task)) continue;
        const count = counts.get(task.threadId) || { running:0, queued:0 };
        if (task === job.active) count.running++; else count.queued++;
        counts.set(task.threadId, count);
      }
    }
    const pages = [];
    let page = t('Active topics: {count}', { count: list.length });
    for (const c of list) {
      const count = counts.get(c.threadId);
      const name = here(c) ? t('Orchestrator · {agent}', { agent: s.agent }) : `${c.title || c.projectKey} · ${c.projectKey} · ${c.agentId}`;
      const line = `${name.replace(/\s+/g,' ').slice(0,240)}${count ? ' · ' + t('running: {running}, queue: {queued}', { running: count.running, queued: count.queued }) : ''}\n${topicDeepLink(c.chatId,c.threadId) || `#${c.threadId}`}`;
      if (page.length + line.length > 3998) { pages.push(page); page = ''; }
      page += (page ? '\n\n' : '') + line;
    }
    return [...pages, page];
  }

  const html = text => String(text).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
  const peerLabels = () => ({ off: t('Off'), project: t('Within the project'), all: t('All projects') });
  const isLeader = ctx => Boolean(bus.enabled() && here(ctx) && validSource(ctx));
  const validSource = ctx => !ctx.threadId || open(topicAt(ctx.chatId, ctx.threadId));
  const connected = () => !s.threadId || open(topicAt(s.chatId, s.threadId));
  // Every screen is sent as Telegram HTML: a literal <placeholder> in a text must not make Telegram refuse it.
  const payload = (text, rows = []) => ({ text:safeHtml(text), reply_markup:{ inline_keyboard:rows } });

  // Only accept actions actually offered on this screen. Keep callback_data short
  // even for long agent names, and expire old confirmations on navigation/restart.
  const screens = new Map();
  function keyboard(ctx) {
    const token = randomBytes(12).toString('base64url');
    const actions = new Map();
    screens.set(token, { chatId:ctx.chatId, threadId:ctx.threadId, generation:s.generation, agent:s.agent, peers:s.peers, connected:!!connected(), actions });
    if (screens.size > 512) screens.delete(screens.keys().next().value);
    return (text, action, value) => {
      const data = `orch:${token}:${actions.size}`;
      actions.set(data, { action, value });
      return { text, callback_data:data };
    };
  }


  // Leader-only model/effort, stored per leader agent. Never touches topic/DM contexts used by workers,
  // and never touches the leader conversation. It applies to the next leader launch, not to a running one.
  const leaderAgent = () => registry.list().find(a => a.id === s.agent);
  function leaderChoices() {
    const agent = leaderAgent();
    if (!agent) return { models:[], levels:[] };
    let list = [];
    try { list = agent.listModels ? agent.listModels(agent.resolvedBin) || [] : []; } catch { list = []; }
    const preferred = list.length > 12
      ? list.filter(m => /neon-(high|xhigh|medium)|flash-(high|medium)|opus-5-5-(high|medium)|sonnet-5-5-(high|medium)|gpt-oss/i.test(m.id)).slice(0,12) : list;
    const models = (preferred.length ? preferred : list.slice(0,12)).filter(m => m?.id);
    const levels = agent.supportsEffort ? (agent.effortLevels || ['low','medium','high','xhigh']) : [];
    return { agent, models, levels };
  }
  // Missing: inherit the launch context. Null: explicitly leave the choice to the CLI.
  const leaderPick = () => ({ model:s.leaderModels?.[s.agent], effort:s.leaderEfforts?.[s.agent] });
  const resolvePick = (pick, inherited) => pick === undefined ? inherited || null : pick;
  function setLeader(patch) {
    for (const [field, value] of Object.entries(patch)) {
      const key = field === 'model' ? 'leaderModels' : 'leaderEfforts';
      (s[key] ||= {})[s.agent] = value;
    }
    save();
  }
  function launch(task, agent, ctx, convId = task.explicitConvId !== undefined ? task.explicitConvId : ctx.convId) {
    const meta = task.orchestra;
    // Voice and workers bypass leader preferences. turnEffort still applies the existing per-turn rules.
    const lead = meta?.leader && !meta.voice && task.agentId === s.agent && meta.generation === s.generation ? leaderPick() : {};
    const codeOnly = agent.id === 'codex' && meta && !meta.leader && !meta.voice && !convId && codeModelOnly(task.projectKey);
    const model = meta?.model || (codeOnly ? CODEX_CODE_MODEL : resolvePick(lead.model, ctx.models?.[agent.id]));
    const effort = turnEffort(agent, task, resolvePick(lead.effort, ctx.efforts?.[agent.id]));
    if (agent.id !== 'codex' || meta?.voice) return { model, effort };
    return codexLaunchDefaults({ convId, model: model ?? lead.model, effort: effort ?? lead.effort });
  }
  function modelPage(ctx, reqPage) {
    const button = keyboard(ctx);
    const { agent, models, levels } = leaderChoices();
    const cur = leaderPick();
    // The menu can be opened from another topic or DM; show the context the leader actually runs in.
    const leaderCtx = getCtx(s.chatId, s.threadId);
    const describe = (pick, inherited, shown = x => x) => `${html(shown(resolvePick(pick, inherited)) || t('CLI default'))}${pick === undefined ? ' ' + t('(inherited)') : ''}`;
    const curId = s.agent === 'claude' && cur.model ? aliasTarget(cur.model) : cur.model;
    const perPage = 5, pages = Math.max(1, Math.ceil(models.length / perPage));
    const curIdx = models.findIndex(m => m.id === curId);
    const page = Math.min(pages - 1, Math.max(0, Number.isInteger(reqPage) ? reqPage : curIdx >= 0 ? Math.floor(curIdx / perPage) : 0));
    const rows = [[button((cur.model === null ? '✅ ' : '') + t('Model: CLI default'), 'lmodel', null)],
      ...models.slice(page * perPage, (page + 1) * perPage).map(m => [button(`${curId === m.id ? '✅ ' : ''}${m.label || m.id}`, 'lmodel', m.id)])];
    if (pages > 1) rows.push([button('◀', 'lpage', (page + pages - 1) % pages), button(`${page + 1}/${pages}`, 'lpage', page), button('▶', 'lpage', (page + 1) % pages)]);
    if (levels.length) rows.push([null, ...levels].map(l => button(`${cur.effort === l ? '✅ ' : ''}${l ?? 'Auto (CLI)'}`, 'leffort', l)));
    rows.push([button(t('♻️ Reset both to CLI defaults'), 'lreset')], [button(t('‹ Back'), 'menu')]);
    return payload(t(`🎛 Leader model · {agent}
Model: {model}
Effort: {effort}

Applies to the leader's next text run (including /o and timers); a reply already in progress does not change. The leader dialog, voice runs and executors are not affected.`, { agent: html(agent?.name || s.agent), model: describe(cur.model, leaderCtx.models?.[s.agent], id => id && s.agent === 'claude' ? `${prettyModel(aliasTarget(id))} · ${aliasTarget(id)}` : id), effort: levels.length ? describe(cur.effort, leaderCtx.efforts?.[s.agent]) : t('not supported') }), rows);
  }

  function setPeers(value) {
    if (s.peers !== value) screens.clear();
    s.peers = value;
    save();
  }

  function buttons(ctx) {
    if (!isLeader(ctx)) return [];
    const voice = voiceButton(ctx.chatId);
    return [[{text:t('🧠 Orchestrator'),callback_data:'orch:open'}, ...(voice ? [voice] : [])]];
  }

  const shiftPage = createShiftPage({ shift:bus.autonomy.shift, payload, projects:() => listProjects().filter(key => key !== '_root' && privacy.visibleTo({ viewerAgent:s.agent, project:key })) });

  function menu(ctx, forum = false) {
    const privateChat = ctx.chatId === owner;
    if (!validSource(ctx) || (!privateChat && ctx.chatId !== s.chatId && !(forum && !bus.enabled()))) {
      return payload(t('The menu is unavailable in this chat or topic.'));
    }
    const button = keyboard(ctx);
    if (!bus.enabled()) return payload(html(status()) + (privateChat ? '' : '\n' + t('Turn it on only in a closed forum: it opens access to the owner\'s sessions.')),
      [[button(t('▶️ Turn on'), 'on')]]);
    const rows = [];
    if (connected()) {
      const voice = voiceButton(ctx.chatId);
      if (voice) rows.push([voice]);
      if (here(ctx) || privateChat) rows.push([{text:t('🔐 Approvals ({count})', { count: bus.approvals.pending().length }),callback_data:'orch:requests:0'}]);
      const offers = here(ctx) || privateChat ? bus.autonomy.proposals().length : 0;
      if (offers) rows.push([{text:t('💡 Proposals ({count})', { count: offers }),callback_data:'orch:pp:0'}]);
      if (accountList().length) rows.push([button(t('🔑 Claude account'), 'accounts')]);
      rows.push([button(t('🌙 Night shift'), 'shift')]);
      rows.push([button(t('🤖 Agent'), 'agents'), button(t('🎛 Model'), 'model'), button(t('🔗 Agent link'), 'peers')],
        [button(t('⏱ Timers'), 'timers', 0), button(t('📚 Topics'), 'topics', 0), button(t('🧠 Memory'), 'memory', 1)]);
    }
    if ((here(ctx) || privateChat) && bus.words.active()) rows.push([stopDeciding()]);
    rows.push([button(t('🔄 Refresh status'), 'menu'), button(t('⏹ Stop'), 'stop')]);
    const manual = accounts?.note?.();
    return payload(`${html(status())}${manual ? `\n${html(manual)}` : ''}\n${isLeader(ctx) && ctx.threadId ? t('Write right in this topic.') : t('Send a task: <code>/o question</code>')}`, rows);
  }

  function sendView(ctx, { text, reply_markup }) {
    return tgSend(ctx.chatId, ctx.threadId, text, { parse_mode:'HTML', reply_markup });
  }

  function sendMenu(ctx, forum = false) {
    return sendView(ctx, menu(ctx, forum));
  }

  function availableProviders(ctx) {
    const tNow = typeof now === 'function' ? now() : Date.now();
    const project = client ? ctx?.projectKey || getCtx(s.chatId, s.threadId)?.projectKey : '_root';
    return agents().filter(id => {
      if (id === s.agent) return false;
      if (privacy.leaderPrivate(s.agent) && !privacy.isPrivateAgent(id)) return false;
      if (project && project !== '_root' && !privacy.check({ project, agent: id }).ok) return false;
      if (id === 'vast' && state.vastSession?.phase !== 'ready') return false;
      if (quotaHeldUntil(state, id, tNow) > 0) return false;
      if (providerLimited?.(id, tNow)) return false;
      return true;
    });
  }

  function agentsPage(ctx, list = agents()) {
    const button = keyboard(ctx);
    const rows = list.length
      ? list.map(id => [button(`${id === s.agent ? '✓ ' : ''}${id}`, 'agent', id)])
      : [];
    const text = list.length
      ? t('Pick the leader. Changing the agent starts a new leader dialog; waiting messages stay in the queue on a compatible switch (within privacy and approval boundaries).')
      : t('No other allowed provider is available right now.');
    return payload(text, [...rows, [button(t('‹ Back'), 'menu')]]);
  }

  // Claude accounts the leader can be moved between (empty unless the leader is Claude and there are several).
  const accountList = () => (s.agent === 'claude' && accounts ? accounts.list() : []);
  const freeAccounts = () => accountList().filter(a => !a.current && !a.until);
  const manual = () => accounts?.manual?.() || null;

  async function accountsPage(ctx, notice = '') {
    const button = keyboard(ctx);
    const rows = [], lines = [];
    if (accountList().length) await accounts.refresh?.(); // the same readings /usage shows
    const manual = accountList().length ? accounts.manual?.() : null;
    for (const a of accountList()) {
      const reset = a.until ? await Promise.resolve(formatReset?.(a.until)).catch(() => null) : null;
      // The two accounts below say it in their own line.
      if (a.until && a.id !== manual?.primary && a.id !== manual?.reserve) lines.push(reset ? t('⏸ {account}: at its limit until {reset}', { account: html(a.id), reset: html(reset) }) : t('⏸ {account}: at its limit', { account: html(a.id) }));
      const label = a.reserve && !a.current ? t('\ud83c\udf99 Orchestrator \u2192 {account}', { account: a.id })
        : manual?.leader && !a.current ? t('\u21a9\ufe0f Orchestrator back to {account}', { account: a.id }) : a.id;
      rows.push([button(`${a.current ? '✓ ' : a.until ? '⏸ ' : ''}${label}`, 'account', a.id)]);
    }
    if (manual) {
      rows.push([manual.tasks ? button(t('\u21a9\ufe0f New tasks back to {account}', { account: manual.primary }), 'atasks', false)
        : button(t('\ud83c\udd95 New tasks \u2192 {account}', { account: manual.reserve }), 'atasks', true)]);
      lines.push(html(manual.line),
        t('Now: orchestrator on {leader}, new tasks on {tasks}.', { leader: html(manual.leader ? manual.reserve : manual.primary), tasks: html(manual.tasks ? manual.reserve : manual.primary) }),
        t('\u2022 Orchestrator: only its dialog moves (a new session with the recent lines), its automatic wake-ups included.\n\u2022 New tasks: every new task, yours and the orchestrator\u2019s, also from its automatic turns; sessions already on the reserve go on there. Waiting and old sessions stay. A night shift needs its own permission.\n\u2022 While this is on and {pct}% or less is left on the ordinary account, no new task starts there: the rest is for the orchestrator.\n\u2022 One waiting task: the Urgent button under it.\nThe choice holds until you switch back.', { pct: manual.floor }));
    }
    const text = rows.length
      ? t('Pick the Claude account of the leader. Switching starts a new leader session with the recent dialog; waiting messages stay in the queue.')
      : t('There is only one Claude account to use.');
    return payload([notice, text, lines.join('\n')].filter(Boolean).join('\n\n'), [...rows, [button(t('‹ Back'), 'menu')]]);
  }

  let limitNotice = null;
  let limitNoticeInFlight = null;

  async function notifyLimit(ctx, { agentId = null, limitKind = 'usage', until = null, episodeAt = null, replyToMsgId = null, actor = null, account = null } = {}) {
    if (!bus.enabled() || !isLeader(ctx) || actor !== owner) return { sent: false };
    const tNow = typeof now === 'function' ? now() : Date.now();
    const id = agentId || s.agent;
    const normUntil = Number.isFinite(until) && until > 0 ? until : null;
    const sameEpisode = (prev) => Boolean(
      prev &&
      prev.chatId === ctx.chatId &&
      prev.threadId === ctx.threadId &&
      prev.generation === s.generation &&
      prev.agentId === id &&
      (episodeAt != null ? prev.episodeAt === episodeAt : prev.until === normUntil)
    );
    if (sameEpisode(limitNoticeInFlight)) return { sent: false, suppressed: true };
    const flight = { chatId: ctx.chatId, threadId: ctx.threadId, generation: s.generation, agentId: id, episodeAt: episodeAt ?? null, until: normUntil };
    limitNoticeInFlight = flight;
    try {
      const entry = registry.getExact?.(id) || registry.list().find(a => a.id === id);
      const name = entry?.shortName || entry?.name || id;
      const provider = account ? `${name} (${account})` : name;
      const reasonMap = {
        five_hour: t('{provider} 5-hour limit', { provider }),
        weekly: t('{provider} weekly limit', { provider }),
        opus: t('{provider} Opus limit', { provider }),
      };
      const reason = reasonMap[limitKind] || t('{provider} limit', { provider });
      let reset = null;
      if (normUntil && typeof formatReset === 'function') {
        try {
          const formatted = await formatReset(normUntil);
          if (typeof formatted === 'string' && formatted.trim()) reset = formatted.trim();
        } catch {}
      }
      const alternatives = availableProviders(ctx);
      const lines = [
        reset
          ? t('⏸ Message queued ({reason}; reset: {reset}). It will start automatically after the reset.', { reason, reset })
          : t('⏸ Message queued ({reason}; reset time unknown). It will start automatically after the reset.', { reason }),
      ];
      if (alternatives.length) lines.push(t('The provider is not switched automatically — you can pick another one below.'));
      const text = lines.join('\n');
      const row = [
        ...(freeAccounts().length ? [{ text: t('🔑 Switch Claude account'), callback_data: 'orch:accounts' }] : []),
        ...(alternatives.length ? [{ text: t('🤖 Switch leader provider'), callback_data: 'orch:agents' }] : []),
      ];
      const reply_markup = { inline_keyboard: row.length ? [row] : [] };
      const markupKey = row.map(b => b.callback_data).join() || 'none';
      if (sameEpisode(limitNotice) && tNow - limitNotice.sentAt < limitCooldownMs) {
        if (limitNotice.text === text && limitNotice.markupKey === markupKey) {
          return { sent: false, suppressed: true };
        }
        if (limitNotice.messageId && editLimitNotice) {
          const edited = await editLimitNotice(ctx.chatId, limitNotice.messageId, text, reply_markup).catch(() => null);
          if (edited) {
            limitNotice = { ...limitNotice, text, markupKey, until: normUntil };
            return { sent: false, edited: true };
          }
        }
        return { sent: false, suppressed: true };
      }
      const opts = {
        ...(replyToMsgId ? { reply_parameters: { message_id: replyToMsgId, allow_sending_without_reply: true } } : {}),
        ...(row.length ? { reply_markup } : {}),
      };
      const sent = await tgSend(ctx.chatId, ctx.threadId, text, opts).catch(() => null);
      if (!sent) return { sent: false };
      limitNotice = {
        chatId: ctx.chatId, threadId: ctx.threadId, generation: s.generation, agentId: id,
        episodeAt: episodeAt ?? null, until: normUntil, text, markupKey,
        messageId: sent?.message_id || null, sentAt: tNow,
      };
      return { sent: true, messageId: sent?.message_id || null };
    } finally {
      if (limitNoticeInFlight === flight) limitNoticeInFlight = null;
    }
  }

  function memoryPage(ctx, tab, number, change) {
    const button = keyboard(ctx);
    const view = memory.review(privacy.leaderScope(s.agent), tab, number, change);
    const {page, pages, pending, revision} = view;
    const reviewing = tab === 'curate';
    const rows = [[button(t('Active'), 'memory', 1), button(t('To review ({count})', { count: pending }), 'curate', 1)]];
    const action = (label, op, item) => button(label, 'moderate', {tab,page,op,id:item.id,revision:item.revision});
    for (const item of view.rows) {
      rows.push(item.pending ? [action(`✅ #${item.id}`, 'approve', item), action(`❌ #${item.id}`, 'reject', item)]
        : [action(item.pinned ? t('Unpin 📌 #{id}', { id: item.id }) : `📌 #${item.id}`, item.pinned ? 'unpin' : 'pin', item)]);
    }
    const nav = [];
    if (page > 1) nav.push(button(t('← Earlier'), tab, page-1));
    if (page < pages) nav.push(button(t('Next →'), tab, page+1));
    if (nav.length) rows.push(nav);
    if (reviewing && pending) rows.push([button(t('✅ Accept all'), 'confirmAll', {tab,page,op:'all',revision,pending})]);
    rows.push([button(t('‹ Orchestrator'), 'menu')]);
    const lines = view.rows.map(item => html(item.text));
    return payload([t('<b>Orchestrator memory · {tab}</b> · {page}/{pages}', { tab: reviewing ? t('To review') : t('Active'), page, pages }),
      view.notice, lines.join('\n\n') || t('No entries.')].filter(Boolean).join('\n\n'), rows);
  }

  function approvalCard(a, page = null) {
    const labels = {pending:t('Awaiting a decision'), approved:t('Confirmed'), queued:t('Confirmed, queued - it will start by itself when the folder is free'), rejected:t('Rejected'), failed:t('Not sent. Create a new request.'), expired:t('Expired'),cancelled:t('Cancelled')};
    const batch = a.kind === 'review_batch';
    // One morning message: track D's approvals list rides on this review card; its "accept all" covers both.
    const pendingRows = batch && a.status === 'pending' ? a.items.filter((_, i) => !a.rows?.[i]).length : 0;
    const morning = batch && a.digest?.section ? digest.sectionView(a.digest.section, { extraReady: pendingRows }) : null;
    const problem = a.error || (a.status === 'failed' ? t('Unknown error') : '');
    // Who decided, when it was not a button: the owner's word, ORBIT under his delegation, or ORBIT withdrawing its own.
    const decidedBy = a.status === 'pending' ? '' : a.by === 'word' ? (['rejected','cancelled'].includes(a.status) ? t('Rejected by your word') : t('Confirmed by your word'))
      : a.by === 'trust' ? t('ORBIT decided under your delegation')
        : a.by === 'orbit' ? (a.revoked ? t('Withdrawn by ORBIT') : t('Rejected by ORBIT')) : a.by === 'server' ? t('Closed by itself') : '';
    const lines = batch ? [] : [`🔐 <b>${labels[a.status]}</b> · #${a.id}`,
      t('Project: <code>{project}</code> · {agent}', { project: html(a.project), agent: html(a.agent) }),
      t('Session: <code>{session}</code>', { session: html(a.target || t('new')) }),
      t('<b>Action:</b> {summary}', { summary: html(a.summary) }), t(`Full task:
<pre>{text}</pre>`, { text: html(a.text) })];
    if (a.kind === 'post') {
      const result = {publishing:t('Sending started, the status is being confirmed'),published:t('Published'),failed:t('Publishing was not confirmed. Check the channel before retrying.')};
      lines.splice(0,lines.length, `🔐 <b>${result[a.status] || labels[a.status]}</b> · #${a.id}`,
        `<b>${html(a.summary)}</b>`, t('Full preview in the orchestrator chat: #{id}{photo}.', { id: a.previewId, photo: a.coverHash || a.photoId ? ' · ' + t('with photo') : '' }),
        `<pre>${html(a.text.slice(0,2600))}</pre>${a.text.length > 2600 ? '… ' + t('(excerpt)') : ''}`);
      if (a.publishedId) {
        const target = a.channel.startsWith('-100') ? `c/${a.channel.slice(4)}` : a.channel.slice(1);
        lines.push(`https://t.me/${target}/${a.publishedId}`);
      }
    }
    if (batch) {
      const result = { reviewing:t('Recording the review decision'), approved:t('Review approved'), rejected:t('Review rejected'), failed:t('Review not recorded') };
      // The paged view can carry only this first line forward to the next card.
      const failure = a.status === 'failed' ? ` · ${html(problem)}` : '';
      const rowLabel = { accepted:t('accepted'), rejected:t('rejected'), failed:t('not accepted'), closed:t('closed, no longer current') };
      const mixed = a.rows?.includes('accepted') && a.rows?.some(x => x && x !== 'accepted');
      lines.push(`🔐 <b>${mixed && a.status !== 'pending' ? t('Review recorded row by row') : result[a.status] || labels[a.status]}</b> · #${a.id}${failure}`);
      const reviewRows = a.items.map((item, i) => '\n' + `${a.items.length > 1 ? `<b>${i + 1}.</b> ` : ''}${a.rows?.[i] ? `<b>${rowLabel[a.rows[i]] || a.rows[i]}</b> · ` : ''}` + t('Project: {project} · Branch: {branch}\nCommit: {commit}\nItem: {id} · Run: {runId}',
        Object.fromEntries(Object.entries(item).map(([key, value]) => [key, `<code>${html(value)}</code>`]))));
      // The digest shares one Telegram message (4096) with the exact review rows, which are never shortened.
      const room = Math.max(500, 3700 - reviewRows.join('\n').length - (morning ? morning.text.length + 2 : 0));
      if (a.digest) lines.push(...clampLines(digestLines(a.digest, room), room), '');
      lines.push(t('Ready branches: record a review decision only. No push, merge, or deployment.'), ...reviewRows);
      if (morning) lines.push('', morning.text);
    }
    if (decidedBy) {
      lines.splice(1, 0, `<b>${decidedBy}</b>${a.reason ? `: ${html(a.reason)}` : ''}`);
      if (a.evidence) lines.splice(2, 0, t('Commit: <code>{commit}</code> · checks: {checks} · way back: {rollback}', { commit: html(a.evidence.commit.slice(0, 12)), checks: html(a.evidence.checks), rollback: html(a.evidence.rollback) }));
    }
    if (a.status === 'expired') lines.push(t('The buttons expired. Ask the orchestrator to request it again if it is still needed.'));
    if (problem && !(batch && a.status === 'failed')) lines.push(`⚠️ ${a.status === 'pending' ? t('Not started') : t('Error')}: ${html(problem)}`);
    const rows = [];
    if (a.status === 'pending') {
      lines.push(t('Until {date}', { date: new Date(a.expiresAt).toISOString() }));
      const suffix = page == null ? '' : `:${page}`;
      const undecided = batch ? a.items.map((_, i) => i).filter(i => !a.rows?.[i]) : [];
      const accept = morning?.buttons?.[0]?.[0] || {text:batch ? (a.digest ? t('✅ Accept all ready ({count})', { count: undecided.length }) : t('✅ Approve review')) : t('✅ Confirm'),callback_data:`orch:yes:${a.id}${suffix}`};
      rows.push([accept, {text:batch && a.digest ? t('❌ Reject all') : t('❌ Reject'),callback_data:`orch:no:${a.id}${suffix}`}]);
      // Per-row decisions go through the same engine; only shown when there is a choice to make.
      if (batch && a.items.length > 1) {
        for (let i = 0; i < undecided.length; i += 2) {
          rows.push(undecided.slice(i, i + 2).flatMap(k => [{text:`✅ ${k + 1}`,callback_data:`orch:ry:${a.id}:${k}`},{text:`❌ ${k + 1}`,callback_data:`orch:rn:${a.id}:${k}`}]));
        }
      }
      if (batch && a.digest && !a.digest.shift) rows.push([{text:t('⏸ Pause nights'),callback_data:'orch:np'}]);
    }
    return payload(lines.join('\n'),rows);
  }
  function approvalList(index = 0, message) {
    const list = bus.approvals.pending();
    if (message?.id) for (const other of list) {
      if (other.views) other.views = other.views.filter(v => v.chatId !== message.chatId || v.id !== message.id);
    }
    const page = Math.max(0, Math.min(index,list.length-1));
    const a = list[page];
    const view = a ? approvalCard(a,page) : payload(t('🔐 No pending approvals.'));
    if (a) {
      view.text = t(`🔐 Approvals · {page}/{total}
{text}`, { page: page+1, total: list.length, text: view.text });
      if (message?.id) {
        a.views = [...(a.views || []),message].slice(-8);
        save();
      }
    }
    const row = [];
    if (page) row.push({text:t('← Earlier'),callback_data:`orch:requests:${page-1}`});
    row.push({text:t('‹ Menu'),callback_data:'orch:requests:back'});
    if (page+1 < list.length) row.push({text:t('Next →'),callback_data:`orch:requests:${page+1}`});
    view.reply_markup.inline_keyboard.push(row);
    return view;
  }
  // One copy of a card: edit with retries; a decided card that cannot be edited at least loses its buttons.
  function deliverCopy(a, chatId, id, card) {
    return deliverCard({ edit:() => editApproval(chatId,id,card),
      strip: stripApproval && a.status !== 'pending' ? () => stripApproval(chatId,id) : null,
      sleep: cardSleep, tag:{ id:a.id, status:a.status } });
  }
  // A card whose buttons moved to the list at the bottom: its text stays true, it has nothing to press.
  const pastCard = (a, card) => ({ text: a.status === 'pending' ? `${card.text}\n${t('The buttons are in the list at the bottom of the chat.')}` : card.text,
    reply_markup: { inline_keyboard: [] } });
  async function moveCard(a) {
    if (!editApproval) return;
    const copies = [...(a.views || []), { chatId: a.chatId, id: a.cardId }].filter(v => v.id);
    if (!copies.length) return;
    a.pastCards = [...(a.pastCards || []), ...copies].slice(-12);
    a.views = [];
    delete a.cardId;
    await Promise.all(copies.map(v => deliverCopy(a, v.chatId, v.id, pastCard(a, approvalCard(a)))));
  }
  async function updateCard(a, skip = null) {
    await digest.redraw(a.id).catch(() => {});
    if (!editApproval) return;
    const card = approvalCard(a);
    await Promise.all((a.pastCards || []).map(v => deliverCopy(a, v.chatId, v.id, pastCard(a, card))));
    const copies = [...(a.views || []),{chatId:a.chatId,id:a.cardId}]
      .filter(v => v.id && !(skip && v.chatId === skip.chatId && v.id === skip.id));
    await Promise.all(copies.map(v => deliverCopy(a,v.chatId,v.id,card)));
  }
  // The Mini App buttons go through the very same decide() as the Telegram ones; the Telegram cards are updated too.
  async function decideApproval(id, approve) {
    if (!bus.enabled() || !connected()) throw Object.assign(new Error(t('Orchestration is off or has changed.')), { status: 409 });
    let decided;
    try { decided = await bus.approvals.decide(id, approve, owner, 'miniapp'); }
    catch (error) { throw Object.assign(new Error(safeReason(error)), { status: 400 }); }
    if (decided.changed && decided.record) await updateCard(decided.record);
    return decided;
  }
  // A delegation was opened (with a button to stop it) or is over (one summary).
  async function notifyDelegation({ kind, text }) {
    const sent = await tgSend(s.chatId, s.threadId, html(text), { parse_mode:'HTML',
      ...(kind === 'opened' ? { reply_markup:{ inline_keyboard:[[stopDeciding()]] } } : {}) });
    if (!sent?.message_id) throw Error('Telegram did not accept the message.');
    // The stop button of an ended or replaced notice would have nothing to stop: it goes.
    const old = s.trustNotice;
    if (old) await Promise.resolve(stripApproval?.(old.chatId, old.id)).catch(() => {});
    s.trustNotice = kind === 'opened' ? { chatId: s.chatId, id: sent.message_id } : null;
    save();
  }
  const stopDeciding = () => ({ text:t('✋ Stop deciding for me'), callback_data:'orch:trust:off' });
  // A release confirmed by ORBIT names a commit that must exist in the project. null: it cannot be checked here.
  async function commitExists(a, commit) {
    const dir = a.workdir || getProjectDir(a.project);
    if (!dir) return null;
    try { await safeGit(dir, ['rev-parse', '--git-dir'], { timeout: 10_000 }); } catch { return null; }
    try { await safeGit(dir, ['cat-file', '-e', `${commit}^{commit}`], { timeout: 10_000 }); return true; }
    catch { return false; }
  }
  // What a branch is now. head null: no such branch; merged: all of it is in the default branch. null: cannot be told.
  // What a working copy has checked out: branch, commit, its time and subject. null: no branch or not a repository.
  async function headOf(workdir) {
    if (!workdir) return null;
    const run = async args => String(await safeGit(workdir, args, { timeout: 10_000 })).trim();
    try {
      const branch = await run(['symbolic-ref', '--quiet', '--short', 'HEAD']);
      const [commit, seconds, ...subject] = (await run(['log', '-1', '--format=%H%x09%ct%x09%s'])).split('\t');
      return { branch, commit, at: Number(seconds) * 1000, subject: subject.join('\t'), base: ['main', 'master'].includes(branch) ? branch : 'main' };
    } catch { return null; }
  }
  async function shared(project, commit, other) {
    const dir = getProjectDir(project);
    if (!dir) return [];
    try { return await sharedCommits(args => safeGit(dir, args, { timeout: 20_000 }), commit, other); }
    catch (error) { log({ event: 'orchestra.feed.shared', project, error: String(error?.message).slice(0, 200) }); return []; }
  }
  // A card of the acceptance feed: a clip, or two pictures with the text under the first one. -> message ids
  async function sendFeed({ media = [], caption, text }) {
    if (!media.length) {
      const message = await tgSend(s.chatId, s.threadId, text || caption, { parse_mode: 'HTML' });
      return [message?.message_id].filter(Boolean);
    }
    if (!uploadPhoto) throw new Error('No upload route.');
    const ids = [];
    for (const [i, m] of media.entries()) {
      const id = await uploadPhoto({ chatId: s.chatId, threadId: s.threadId }, { name: m.name, bytes: m.bytes, photo: m.kind === 'photo', video: m.kind === 'video', caption: i ? '' : caption, html: true });
      if (Number.isSafeInteger(id)) ids.push(id);
    }
    return ids;
  }
  async function inspectBranch(project, workdir, branch) {
    const dir = workdir || getProjectDir(project);
    if (!dir || ['main', 'master', 'HEAD'].includes(branch)) return null;
    const run = args => safeGit(dir, args, { timeout: 10_000 });
    try { await run(['rev-parse', '--git-dir']); } catch { return null; }
    let head = null;
    for (const ref of [`refs/heads/${branch}`, `refs/remotes/origin/${branch}`]) {
      try { head = String(await run(['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`])).trim(); break; } catch {}
    }
    if (!head) return { head: null, merged: false };
    return { head, merged: await inDefaultBranch(run, head) === true };
  }
  async function mergedCommit(project, commit) {
    const dir = getProjectDir(project);
    return dir ? inDefaultBranch(args => safeGit(dir, args, { timeout: 10_000 }), commit) : null;
  }
  async function notifyApproval(a) {
    const view = approvalCard(a);
    if (a.kind !== 'review_batch') {
      notifyVoice?.(a.kind === 'post' ? t('The publication is waiting for your confirmation.') : t('There is a new approval. Check the card in Telegram.'));
    }
    return tgSend(a.chatId,a.threadId,view.text,{parse_mode:'HTML',reply_markup:view.reply_markup});
  }
  async function callback(ctx, data, editOrSend, actor, messageId, answer = null) {
    if (!data?.startsWith('orch:')) return false;
    // The footer belongs to a transcript message, never an editable menu.
    if (data === 'orch:open') {
      if (actor !== owner || !isLeader(ctx)) return false;
      return sendMenu(ctx);
    }
    if (data === 'orch:agents') {
      if (actor !== owner || !isLeader(ctx) || !connected()) return false;
      return sendView(ctx, agentsPage(ctx, availableProviders(ctx)));
    }
    if (data === 'orch:accounts') {
      if (actor !== owner || !isLeader(ctx) || !connected()) return false;
      return sendView(ctx, await accountsPage(ctx));
    }
    if (data === 'orch:trust:off') {
      if (actor !== owner || !validSource(ctx) || !(ctx.chatId === owner || ctx.chatId === s.chatId)) return false;
      const closed = bus.words.close('owner');
      void answer?.(closed ? t('Stopped. ORBIT no longer decides for you.') : t('No delegation is open.'));
      if (closed) await bus.words.flush();
      else await tgSend(ctx.chatId, ctx.threadId, t('No delegation is open.')).catch(() => {});
      return true;
    }
    // Morning digest: pause night runs (owner only); work already running is not interrupted.
    if (data === 'orch:np') {
      if (actor !== owner || !bus.enabled() || !connected() || !validSource(ctx) || !(here(ctx) || ctx.chatId === owner)) return false;
      bus.autonomy.setSchedule('manual');
      return tgSend(ctx.chatId, ctx.threadId, t('Night runs are paused (schedule: manual). Resume: /orchestrator autonomy night'));
    }
    // Proposals from reports: the buttons carry the row's id, so they work after a restart and say so when it is closed.
    const offer = /^orch:p([pyn]):(?:([0-9a-f-]{36}):)?(\d{1,3})$/.exec(data);
    if (offer) {
      if (actor !== owner || !bus.enabled() || !connected() || !validSource(ctx) || !(here(ctx) || ctx.chatId === owner)) return false;
      const [, op, id, page] = offer;
      let notice = '';
      if (op !== 'p') {
        const row = bus.autonomy.proposals().find(x => x.id === id);
        try {
          notice = !row ? t('This proposal is already closed.')
            : op === 'y' ? t('Taken: {title}', { title: bus.autonomy.accept(id).title }) : t('Closed: {title}', { title: bus.autonomy.dismiss(id).title });
        } catch (error) { notice = `⚠️ ${safeReason(error)}`; }
      }
      return editOrSend(proposalPage(bus.autonomy.proposals(), page, notice));
    }
    const card = /^orch:k:/.test(data);
    if (card) {
      if (actor !== owner || !validSource(ctx) || !(ctx.chatId === owner || ctx.chatId === s.chatId)) return false;
      const view = bus.enabled() ? cardPress(ctx, data) : payload(html(status()));
      return view ? editOrSend(view) : false;
    }
    // A request that closed meanwhile (cancelled by a leader switch, expired, decided) shows its card, also when the
    // orchestrator has since been switched off or moved.
    const closedCard = async id => {
      const a = bus.approvals.get(id);
      if (actor !== owner || !a || a.owner !== owner || ['pending', 'reviewing'].includes(a.status) ||
          !(ctx.chatId === owner || ctx.chatId === a.chatId)) return false;
      await editOrSend(approvalCard(a));
      return true;
    };
    const rowVote = /^orch:r(y|n):([a-f0-9]{20}):(\d)$/.exec(data);
    if (rowVote) {
      if (actor !== owner || !bus.enabled() || !connected() || !validSource(ctx) || !(here(ctx) || ctx.chatId === owner)) return closedCard(rowVote[2]);
      let decided;
      try { decided = await bus.approvals.decideRow(rowVote[2], Number(rowVote[3]), rowVote[1] === 'y', actor); }
      catch (error) { return editOrSend(payload(t('⚠️ The decision was not accepted: {reason}', { reason: html(safeReason(error)) }))); }
      const {record:a,changed} = decided;
      if (!a) return await closedCard(rowVote[2]) || editOrSend(payload(t('The request is unavailable.')));
      const card = approvalCard(a);
      // Other copies of the card get the reliable delivery (retries, buttons stripped as a last resort).
      const others = changed ? updateCard(a, { chatId: ctx.chatId, id: messageId }) : null;
      await editOrSend(card);
      await others;
      return true;
    }
    const line = /^orch:dg:(y|n):([a-f0-9]{12}):(\d{1,2})$/.exec(data);
    if (line) {
      if (actor !== owner || !bus.enabled() || !connected() || !validSource(ctx) || !(here(ctx) || ctx.chatId === owner)) return false;
      try {
        const decided = await digest.decideOne(line[2], Number(line[3]), line[1] === 'y', actor);
        if (!decided.changed) void answer?.(decided.reason || t('Already decided.'));
        if (!decided.card) return editOrSend(payload(t('This list was already decided or is outdated. Open /orchestrator approvals.')));
        return decided.hosted ? true : editOrSend(decided.card);
      } catch (error) {
        return editOrSend(payload(t('⚠️ The decision was not accepted: {reason}', { reason: html(safeReason(error)) })));
      }
    }
    const batch = /^orch:dg:(all|later):([a-f0-9]{12})$/.exec(data);
    if (batch) {
      if (actor !== owner || !bus.enabled() || !connected() || !validSource(ctx) || !(here(ctx) || ctx.chatId === owner)) return false;
      if (batch[1] === 'later') {
        // The list keeps its buttons: it may be the only place they are.
        digest.snooze(batch[2], actor);
        await answer?.(t('⏰ Fine, I will remind you with the next morning list.'));
        return true;
      }
      try {
        const hosted = Boolean(digest.state().digests.find(x => x.id === batch[2])?.hosted);
        const decided = await digest.decideAll(batch[2], actor, 'telegram');
        // A list riding on the morning message was redrawn in place (with the rest of that message).
        if (!decided.changed) {
          // A second press never takes away what is still waiting on the card.
          await answer?.(decided.record?.status === 'deciding' ? t('Already in progress.') : t('This list was already decided or is outdated. Open /orchestrator approvals.'));
          if (hosted || decided.record?.status === 'deciding') return true;
          return editOrSend(digest.cardOf(batch[2]) || payload(t('This list was already decided or is outdated. Open /orchestrator approvals.')));
        }
        if (decided.hosted) return true;
        return editOrSend(decided.card);
      } catch (error) {
        return editOrSend(payload(t('⚠️ The decision was not accepted: {reason}', { reason: html(safeReason(error)) })));
      }
    }
    const ticket = /^orch:tk:(send|close|edit|drop|pay):([a-f0-9]{8})$/.exec(data);
    if (ticket) {
      if (actor !== owner || !bus.enabled() || !connected() || !validSource(ctx) || !(here(ctx) || ctx.chatId === owner)) return false;
      try {
        const decided = await tickets.decide(ticket[2], ticket[1], actor);
        if (decided.hint) { await tgSend(ctx.chatId, ctx.threadId, decided.hint); return true; }
        if (!decided.changed) return editOrSend(payload(t('This ticket card was already decided or is outdated.')));
        if (decided.record.kind === 'payout') {
          // A payout is pressed from the morning list: that message keeps its other buttons, the result is a message of its own.
          const result = tickets.card(decided.record);
          const message = await tgSend(ctx.chatId, ctx.threadId, result.text, { parse_mode: 'HTML', reply_markup: result.reply_markup });
          if (message?.message_id) { decided.record.chatId = ctx.chatId; decided.record.messageId = message.message_id; save(); }
          return true;
        }
        return editOrSend(tickets.card(decided.record));
      } catch (error) {
        return editOrSend(payload(t('⚠️ The decision was not accepted: {reason}', { reason: html(safeReason(error)) })));
      }
    }
    const requests = /^orch:requests:(back|\d{1,2})$/.exec(data);
    const vote = /^orch:(yes|no):([a-f0-9]{20})(?::(\d{1,2}))?$/.exec(data);
    if (requests || vote) {
      if (actor !== owner || !bus.enabled() || !connected() || !validSource(ctx) ||
          !(here(ctx) || ctx.chatId === owner)) return vote ? closedCard(vote[2]) : false;
      const message = {chatId:ctx.chatId,id:messageId};
      if (requests?.[1] === 'back') {
        for (const a of bus.approvals.pending()) if (a.views) a.views = a.views.filter(v => v.chatId !== ctx.chatId || v.id !== messageId);
        save();
        return editOrSend(menu(ctx));
      }
      if (requests) { digest.release(ctx.chatId, messageId); return editOrSend(approvalList(Number(requests[1]),message)); }
      let decided;
      try { decided = await bus.approvals.decide(vote[2],vote[1]==='yes',actor); }
      catch (error) {
        console.error(JSON.stringify({event:'orchestra.approval.decide', id:vote[2], error:safeReason(error)}));
        return editOrSend(payload(t('⚠️ The decision was not accepted: {reason}', { reason: html(safeReason(error)) })));
      }
      const {record:a,changed} = decided;
      if (!a) return await closedCard(vote[2]) || editOrSend(payload(t('The request is unavailable.')));
      // A repeated press never runs the action again (decide() consumed the status before any await);
      // it only says so and redraws the card, which may have missed its earlier update.
      if (!changed && a.status !== 'pending') {
        void answer?.(['publishing','reviewing'].includes(a.status) ? t('Already in progress.') : a.closed ? a.reason : t('Already decided.'));
      }
      const card = approvalCard(a);
      const others = changed ? updateCard(a, message) : null;
      if (vote[3] && changed && a.status !== 'pending' && bus.approvals.pending().length) {
        const next = approvalList(Number(vote[3]),message);
        next.text = `${card.text.split('\n')[0]}\n\n${next.text}`;
        await editOrSend(next);
      } else if (!vote[3] && editApproval && messageId) {
        // The pressed message is the card itself: deliver its final state with retries, not a silent one-shot edit.
        if (await deliverCopy(a, ctx.chatId, messageId, card) === 'failed') await editOrSend(card);
      } else await editOrSend(card);
      await others;
      return true;
    }
    if (actor !== undefined && actor !== owner) return false;
    const token = data.split(':')[1];
    const screen = screens.get(token);
    const choice = screen?.actions.get(data);
    // A menu screen that is gone (restart, leader switch, another screen) is replaced by a fresh one; its action is not run.
    const stale = () => {
      const view = menu(ctx);
      return editOrSend({ ...view, text:`${t('That screen was outdated, nothing was done. Here is the current one.')}\n\n${view.text}` });
    };
    if (!choice || starting || screen.chatId !== ctx.chatId || screen.threadId !== ctx.threadId ||
        screen.generation !== s.generation || screen.agent !== s.agent || screen.peers !== s.peers || screen.connected !== !!connected() || !validSource(ctx)) return stale();
    screens.delete(token);
    const { action, value } = choice;
    if (action === 'on' && !bus.enabled()) return command(ctx, '/orchestrator', 'on', ctx.chatId !== owner);
    if (!bus.enabled() || (ctx.chatId !== owner && ctx.chatId !== s.chatId)) return stale();
    const home = () => editOrSend(menu(ctx));
    if (action === 'menu') return home();
    if (action === 'disable') {
      disable({ explicit: true });
      return editOrSend(payload(t('The orchestrator and timers are off. Executors that are already running were not stopped.')));
    }
    if (connected() && (action === 'memory' || action === 'curate')) return editOrSend(memoryPage(ctx, action, value));
    if (connected() && action === 'moderate') return editOrSend(memoryPage(ctx, value.tab, value.page, value));
    const button = keyboard(ctx);
    const show = (text, rows = []) => editOrSend(payload(text, [...rows, [button(t('‹ Back'), 'menu')]]));
    if (action === 'stop') return show(t('Stop the leader, clear its queue and delete all timers? Executors will keep working.'),
      [[button(t('Yes, stop'), 'disable')]]);
    if (!connected()) return stale();
    if (action.startsWith('shift')) {
      if (actor !== owner) return false;
      const view = shiftPage.press(button, action, value);
      return view ? editOrSend(view) : stale();
    }
    if (action === 'agents') return editOrSend(agentsPage(ctx));
    if (action === 'agent') {
      if (!agents().includes(value)) return stale();
      try {
        configure({ chatId:s.chatId, threadId:s.threadId, agent:value });
      } catch (error) {
        log({ event:'orchestra.agent.switch', agent:value, error:safeReason(error) });
        const back = keyboard(ctx);
        return editOrSend(payload(t('⚠️ Could not switch the leader and save state. The previous provider is kept.'), [[back(t('‹ Back'), 'menu')]]));
      }
      return home();
    }
    if (action === 'accounts') return editOrSend(await accountsPage(ctx));
    if (action === 'account') {
      const pick = accountList().find(a => a.id === value);
      if (!pick) return stale();
      if (pick.current) return editOrSend(await accountsPage(ctx));
      if (pick.until && !(manual()?.leader && !pick.reserve)) return editOrSend(await accountsPage(ctx, t('⚠️ This account is at its limit. Pick a free one.')));
      try { accounts.use(value); }
      catch (error) {
        log({ event:'orchestra.account.switch', account:value, error:safeReason(error) });
        return editOrSend(await accountsPage(ctx, t('⚠️ Could not switch the account.')));
      }
      return editOrSend(await accountsPage(ctx, t('✅ The leader now uses the Claude account {account}. The next reply starts a new session.', { account: html(value) })));
    }
    if (action === 'atasks') {
      if (!accountList().length || !accounts.manual?.()) return stale();
      const done = accounts.tasks(value === true);
      return editOrSend(await accountsPage(ctx, done ? '' : t('\u26a0\ufe0f This account is at its limit. Pick a free one.')));
    }
    if (action === 'model') return editOrSend(modelPage(ctx));
    if (action === 'lpage') return editOrSend(modelPage(ctx, Number.isInteger(value) ? value : undefined));
    if (action === 'lmodel' || action === 'leffort' || action === 'lreset') {
      setLeader(action === 'lreset' ? { model:null, effort:null } : { [action === 'lmodel' ? 'model' : 'effort']:value });
      return editOrSend(modelPage(ctx));
    }
    if (action === 'peers') return show(t('Link between executors (peers)'), Object.entries(peerLabels()).map(([id, label]) =>
      [button(`${id === s.peers ? '✓ ' : ''}${label}`, 'peer', id)]));
    if (action === 'peer' || action === 'allow') {
      const levels = Object.keys(peerLabels());
      if (action === 'peer' && levels.indexOf(value) > levels.indexOf(s.peers)) {
        return show(t('Allow executors to see other sessions and send them messages {scope}?', { scope: value === 'all' ? t('in all projects') : t('within its own project') }),
          [[button(t('Yes, allow'), 'allow', value)]]);
      }
      setPeers(value);
      return home();
    }
    const nav = (first, more) => {
      const row = [];
      if (value > first) row.push(button(t('← Earlier'), action, value - 1));
      if (more) row.push(button(t('Next →'), action, value + 1));
      return row.length ? [row] : [];
    };
    if (action === 'topics') {
      const pages = topicPages();
      return show(html(pages[value] || pages[0]), nav(0, value + 1 < pages.length));
    }
    if (action === 'confirmAll') return editOrSend(payload(
      t('Accept all entries on all pages of the orchestrator memory ({count})?', { count: value.pending }),
      [[button(t('✅ Yes, accept all'), 'moderate', value)], [button(t('‹ Back'), 'curate', value.page)]]));
    if (action === 'timers') {
      const timers = scheduler.list();
      const page = timers.slice(value * 3, value * 3 + 3);
      const lines = page.map((r,i) => `${i+1}. ${r.event || new Date(r.nextAt).toISOString()} · ${r.reason}`);
      const rows = page.map((r,i) => [button(t('Cancel #{number}', { number: i+1 }), 'cancel', r.id)]);
      return show(html(lines.join('\n\n') || t('No timers.')), [...rows, ...nav(0, timers.length > (value+1)*3)]);
    }
    if (action === 'cancel') return show(scheduler.cancel(value) ? t('The timer was cancelled.') : t('The timer is no longer available.'),
      [[button(t('⏱ Timers'), 'timers', 0)]]);
    return stale();
  }

  let starting = null;
  let connection;
  async function enable(ctx, forum, send) {
    const token = starting = { chatId:ctx.chatId };
    try {
      const { chatId } = ctx;
      const sameChat = chatId === s.chatId;
      const agent = sameChat && agents().includes(s.agent) ? s.agent : ctx.agentId;
      if (!agents().includes(agent)) return send(t('First pick an installed agent via /agent.'));
      const existing = forum && sameChat && topicAt(chatId, s.threadId);
      let id = open(existing) ? existing.threadId : 0;
      for (;;) {
        if (forum && !id) id = (await createProjectTopic(chatId, client ? ctx.projectKey : '_root', t('🧠 Orchestrator'), { agentId:agent, silent:true })).threadId;
        if (starting !== token) return;
        if (forum && !(id > 1)) throw Error(t('Could not create the topic.'));
        try {
          await tgSend(chatId, id, t(`🧠 Orchestrator · {agent}. {hint} Access to the owner's sessions is on. /orchestrator — controls.`, { agent, hint: id ? t('Write right here.') : t('Write /o and a question.') }));
          break;
        } catch (error) {
          if (!existing || id !== existing.threadId || !/message thread not found|topic[_ ](?:closed|deleted)|thread[_ ]not[_ ]found/i.test(error.message)) throw error;
          existing.closed = true;
          save();
          id = 0;
        }
      }
      if (starting !== token) return;
      if (id && !open(topicAt(chatId, id))) throw Error(t('The topic is no longer available. Repeat /orchestrator on.'));
      configure({ chatId, threadId:id, agent });
      await sendMenu({ chatId, threadId:id });
      if (id && ctx.threadId !== id && bus.enabled() && here({ chatId, threadId:id })) await sendMenu(ctx);
    } finally {
      if (starting === token) starting = null;
    }
  }

  // On by default: the owner's first message in the private chat connects the orchestrator
  // unless the owner has explicitly turned it off with /orchestrator off.
  async function autoEnable(ctx, defaultAgent) {
    if (ctx.chatId !== owner || ctx.threadId || bus.enabled() || s.explicitOff || starting) return false;
    const agent = agents().includes(defaultAgent) ? defaultAgent : agents().find(id => id === ctx.agentId) || agents()[0];
    if (!agent) return false;
    try {
      configure({ chatId: ctx.chatId, threadId: 0, agent });
    } catch { return false; }
    // Not awaited: the owner's own message (e.g. a photo album) must not wait for the notice.
    tgSend(ctx.chatId, 0, t('Orchestrator is on. Turn off: /orchestrator off')).catch(() => {});
    return true;
  }

  // said: the owner's own words of this command as the bot recorded them (owner-words.mjs).
  async function command(ctx, cmd, arg = '', forum = false, said = []) {
    const { chatId, threadId } = ctx;
    const send = text => tgSend(chatId, threadId, String(text).slice(0,4000));
    const privateChat = chatId === owner;
    arg = arg.trim();
    try {
      if (cmd === '/feature_launch') {
        if (!privateChat) return send(t('Feature launches can only be recorded in the owner’s private chat.'));
        if (!metricsJournal) return send(t('Core metrics are not configured.'));
        const [project, decisionId, launchId, launchedAt, extra] = arg.split(/\s+/);
        const usage = t('Usage: /feature_launch <core-slug> <decision-id> <launch-reference> [UTC timestamp]. Record only after the feature reached users.');
        if (!project || !decisionId || !launchId || extra) return send(usage);
        const result = metricsJournal.record({ project, decisionId: decisionId.replace(/^#/, ''), launchId, launchedAt: launchedAt ?? (now ?? Date.now)(), source: 'owner' });
        if (result.code === 'invalid-decision') return send(t('Create or select a decision in the exact project scope first.'));
        if (!result.ok) return send(usage);
        if (result.created) void metricsJournal.tick().catch(() => {});
        return send(result.created ? t('Launch recorded. The 24h and 7d comparisons will fill in as data becomes available.') : t('This launch is already recorded.'));
      }
      if (cmd === '/card') {
        if (!privateChat && (!bus.enabled() || chatId !== s.chatId)) return send(t('The project card is available in a private chat or the connected forum.'));
        if (!bus.enabled()) return send(status());
        const view = cardCommand(ctx, arg);
        return tgSend(chatId, threadId, view.text.slice(0, 4000), { parse_mode: 'HTML', reply_markup: view.reply_markup });
      }
      if (cmd === '/memory') {
        if (!privateChat && (!bus.enabled() || chatId !== s.chatId)) return send(t('Memory is available in a private chat or the connected forum.'));
        const project = bus.enabled() && here(ctx) && ctx.isTopic ? privacy.leaderScope(s.agent) : ctx.projectKey;
        return send(memory.command(project, arg, { visible: privateChat ? { owner: true } : undefined }));
      }
      if (cmd === '/orchestrator' && arg === 'on') {
        if (!privateChat && !forum) return send(t('A private chat or a forum is required.'));
        if (starting) return send(t('The orchestrator is already connecting.'));
        connection = enable(ctx, forum && !privateChat, send);
        return await connection;
      }
      // Telegram updates can overlap while createForumTopic/sendMessage is in flight.
      if (starting && !(cmd === '/orchestrator' && arg === 'off')) await connection;
      if (!bus.enabled() && forum && cmd === '/orchestrator' && (!arg || arg === 'status')) return sendMenu(ctx, true);
      if (!privateChat && chatId !== s.chatId && !(arg === 'off' && starting?.chatId === chatId)) return send(t(`Closed forums only: /orchestrator on will open access to the owner's projects here.`));
      if (cmd === '/orchestrator' && arg === 'off') {
        starting = null;
        disable({ explicit: true });
        return send(t('The orchestrator and timers are off. Executors that are already running were not stopped.'));
      }
      if (cmd === '/orchestrator' && (!arg || arg === 'status')) return sendMenu(ctx);
      if (cmd === '/model' || cmd === '/models') return isLeader(ctx) ? sendView(ctx, modelPage(ctx)) : undefined;
      if (!bus.enabled()) return send(status());
      if (cmd === '/o') {
        if (!arg) return send(t('Usage: /o question'));
        if (said.length) bus.words.ownerSaid(said);
        const result = await bus.dispatch(bus.leader(), arg, said.length ? { ownerWords: said } : {});
        if ((result?.queued && !(result?.limit && here(ctx))) || !here(ctx)) {
          await send(t('{state} · {location}', { state: result?.queued ? t('Queued') : t('Handed over'), location: location() }));
        }
        return result;
      }
      if (cmd !== '/orchestrator') return;
      if (arg === 'approvals digest' || arg === 'digest') {
        if (!here(ctx) && !privateChat) return send(t('Open approvals in the orchestrator topic or in the private chat.'));
        const sent = await digest.sendDigest('manual', { chatId, threadId });
        return sent ? undefined : send(t('🔐 No pending approvals.'));
      }
      if (arg === 'approvals') {
        if (!here(ctx) && !privateChat) return send(t('Open approvals in the orchestrator topic or in the private chat.'));
        const sent = await digest.sendDigest('asked', { chatId, threadId });
        return sent ? undefined : send(t('🔐 No pending approvals.'));
      }
      if (arg === 'tickets' || arg.startsWith('tickets ') || arg.startsWith('ticket ')) {
        if (!here(ctx) && !privateChat) return send(t('Open tickets in the orchestrator topic or in the private chat.'));
        try { return send(await tickets.command(arg.replace(/^tickets?/, ''), owner)); }
        catch (error) { return send(t('⚠️ {reason}', { reason: safeReason(error) })); }
      }
      if (arg === 'scope' || arg.startsWith('scope ')) {
        if (!here(ctx) && !privateChat) return send(t('Open scopes in the orchestrator topic or in the private chat.'));
        return send(bus.scopes.command(arg.slice(5), owner));
      }
      if (arg === 'topics') {
        for (const page of topicPages()) await send(page);
        return;
      }
      const [action, value, extra] = arg.split(/\s+/);
      if (action === 'peers') {
        if (extra || !['off','project','all'].includes(value)) return send(t('Executor link: {peers}. /orchestrator peers off|project|all', { peers: s.peers }));
        setPeers(value);
        return send(t('Executor link: {peers}', { peers: s.peers }));
      }
      if (action === 'agent') {
        if (extra || !agents().includes(value)) return send(t('Leader: {agent}. /orchestrator agent {agents}', { agent: s.agent, agents: agents().join('|') }));
        checkLocation(s.chatId, s.threadId);
        try {
          configure({ chatId:s.chatId, threadId:s.threadId, agent:value });
        } catch (error) {
          log({ event:'orchestra.agent.switch', agent:value, error:safeReason(error) });
          return send(t('⚠️ Could not switch the leader and save state. The previous provider is kept.'));
        }
        return send(status());
      }
      if (action === 'shift') {
        if (!here(ctx) && !privateChat) return send(t('Open autonomy controls in the orchestrator topic or in the private chat.'));
        return send(shiftPage.command(arg.split(/\s+/).slice(1)));
      }
      if (action === 'feed') {
        if (!here(ctx) && !privateChat) return send(t('Open autonomy controls in the orchestrator topic or in the private chat.'));
        const answer = await bus.feed.command(arg.split(/\s+/).slice(1));
        return answer ? send(answer) : undefined;
      }
      if (action === 'autonomy') {
        if (!here(ctx) && !privateChat) return send(t('Open autonomy controls in the orchestrator topic or in the private chat.'));
        const [, sub = 'status', ...rest] = arg.split(/\s+/);
        const a = bus.autonomy;
        const usage = '/orchestrator autonomy on|off|status|log [project]|goals|goal <project|*> <type> [target] [weight]|night [HH:MM-HH:MM] [Area/City]|always|manual|proposals|accept <id>|dismiss <id>|cleanup [undo]|summary [HH:MM|on|off]|reload';
        const byPrefix = prefix => {
          const hits = a.find(prefix).filter(x => ['todo', 'blocked'].includes(x.status));
          return hits.length === 1 ? hits[0] : null;
        };
        if (sub === 'on' || sub === 'off') {
          if (rest.length) return send(usage);
          a.toggle(sub === 'on');
        } else if (sub === 'log') {
          return send(logLines(a.log({ project: rest[0], limit: 15 })).join('\n'));
        } else if (sub === 'goals') {
          return send(goalLines(a.goals(), a.configIssues()).join('\n'));
        } else if (sub === 'goal') {
          const [project, type, target, weight, extra2] = rest;
          if (!project || !type || extra2) return send(usage);
          const input = { type, ...(target !== undefined ? { target: Number(target) } : {}), ...(weight !== undefined ? { weight: Number(weight) } : {}) };
          const goal = a.setGoal(project, input);
          return send(t('Goal for {project}: {type} · {metric} · target {target} in {days} days · weight {weight}', { project, type: goal.type, metric: goal.metric, target: goal.target, days: goal.horizonDays, weight: goal.weight }));
        } else if (sub === 'night' || sub === 'always' || sub === 'manual') {
          const range = sub === 'night' && rest[0] ? /^(\d{1,2}:\d{2})-(\d{1,2}:\d{2})$/.exec(rest[0]) : null;
          if (sub !== 'night' ? rest.length : rest.length > 2 || (rest[0] && !range)) return send(usage);
          a.setSchedule(sub, range ? { from: range[1], to: range[2], ...(rest[1] ? { tz: rest[1] } : {}) } : {});
          a.toggle(true);
        } else if (sub === 'proposals') {
          return sendView(ctx, proposalPage(a.proposals()));
        } else if (sub === 'accept' || sub === 'dismiss') {
          const row = rest.length === 1 && byPrefix(rest[0]);
          if (!row) return send(t('Item not found: give the first characters of its ID from /orchestrator autonomy proposals.'));
          const updated = sub === 'accept' ? a.accept(row.id) : a.dismiss(row.id);
          return send(sub === 'accept' ? t('Accepted: {title}. It is now runnable; set its impact with the orchestrator if needed.', { title: updated.title }) : t('Dismissed: {title}', { title: updated.title }));
        } else if (sub === 'summary') {
          if (rest.length > 1) return send(usage);
          return send(bus.day.command(rest[0]));
        } else if (sub === 'cleanup') {
          if (rest.length > 1 || (rest[0] && rest[0] !== 'undo')) return send(usage);
          if (rest[0]) return send(t('Proposals returned to the list: {count}', { count: a.restoreCleanup() }));
          const { count, file } = a.cleanup();
          return send(count ? t('Removed old proposals: {count}. The full list is saved in {file}. To bring them back: /orchestrator autonomy cleanup undo', { count, file }) : t('There is nothing to remove.'));
        } else if (sub === 'reload') {
          const issues = bus.reloadAutonomyConfig();
          return send(issues.length ? t('Config issues: {issues}', { issues: issues.slice(0, 5).join('; ') }) : t('Autonomy config reloaded.'));
        } else if (sub !== 'status' || rest.length) return send(usage);
        return send(statusLines(a.summary()).join('\n'));
      }
      if (arg === 'timers') return send(scheduler.list().map(r => `${r.id} · ${r.event || new Date(r.nextAt).toISOString()} · ${r.reason}`).join('\n') || t('No timers.'));
      if (arg.startsWith('cancel ')) return send(scheduler.cancel(arg.slice(7)) ? t('Cancelled.') : t('Not found.'));
      if (arg === 'audit') return send(s.audit.slice(-20).map(e => `${new Date(e.at).toISOString()} ${e.action} ${e.from} → ${e.to}`).join('\n') || t('No deliveries.'));
      const review = /^memory\s+curate(?:\s+(\d+))?$/i.exec(arg);
      if (review && connected()) {
        const view = memoryPage(ctx, 'curate', review[1]);
        return tgSend(chatId, threadId, view.text, {parse_mode:'HTML', reply_markup:view.reply_markup});
      }
      if (arg.startsWith('memory ')) return send(memory.command(privacy.leaderScope(s.agent), arg.slice(7)));
      return send(t(`{status}
/o question
/orchestrator status | topics | on | off
/orchestrator agent {agents}
/orchestrator peers off|project|all
/orchestrator timers | cancel ID | audit | memory list
/orchestrator autonomy on|off|status|night|log|goals|proposals`, { status: status(), agents: agents().join('|') }) + '\n' +
        t('/orchestrator approvals | approvals digest | scope list | scope grant <kind> <project|*> [hours] | scope revoke <id|all>') + '\n' +
        t('/orchestrator tickets [poll] | ticket <id> <new reply text>') + '\n' +
        t('/orchestrator shift HH:MM [sessions] [project,project] | off | both HH:MM | both off'));
    } catch (error) { return send(`⚠️ ${error.message}`); }
  }
  return { ...bus, tick, digest, workspaces: () => bus.autonomy.workspaces(), tickets, decideDigest, decideApproval, close: memory.close, launch, isLeader, menu, buttons, callback, configure, disable, autoEnable, prepare, command, initLeader, finish, endCall, notifyLimit, availableProviders, callSession:id => callSessions.get(id) || null, resumeId, forgetSession };
}
