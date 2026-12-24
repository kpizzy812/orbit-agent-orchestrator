// Queue handoff when the owner manually switches the orchestrator provider.
// Preserves unstarted waiting messages in order without duplicates, never repeats
// started operations, and enforces privacy and approval boundaries.
import { openPrivacy } from '../private/privacy.mjs';
import { t } from '../i18n.mjs';

export function canCarryLimitHold(task, entry) {
  return Boolean(task && entry && entry.kind === 'task' && !task.quotaContinuation && !task.resumeAfterRestart);
}

// A worker's result the old leader had received but not finished with. It is data, not a started operation: the new
// leader gets it again instead of losing it. Everything else that has started is never repeated.
const isDelivery = task => Boolean(task?.orchestra?.leader && task.orchestra.deliveryId && task.orchestra.from && !task.orchestra.ownerApproval && !task.orchestra.voice);
// A worker's signal the limit cut off is kept the same way: it was parked, so nobody else has it.
const isSignal = task => Boolean(task?.orchestra?.leader && task.orchestra.workerNotice && task.orchestra.from && !task.orchestra.ownerApproval && !task.orchestra.voice);
function redeliver(task, started, carries = isDelivery) {
  if (!carries(task)) return null;
  const next = { ...task, resumeAfterRestart: false };
  return started ? { ...next, prompt: `${t('[The leader was switched while handling this result. Check what was already done before repeating any action.]')}\n\n${task.prompt}` } : next;
}

export function migrateLeaderQueue(tasks, { fromAgent, toAgent, fromGeneration, toGeneration, chatId, threadId = 0, privacy = openPrivacy }) {
  if (!Array.isArray(tasks) || !tasks.length) return [];
  // Leaving the private contour: nothing queued for the private leader may cross to a cloud provider.
  if (privacy.leaderPrivate(fromAgent) && !privacy.leaderPrivate(toAgent)) return [];
  const toPrivate = privacy.leaderPrivate(toAgent);
  const seenIds = new Set();
  const seenDeliveries = new Set();
  const seenRequests = new Set();
  const out = [];
  for (const task of tasks) {
    const meta = task?.orchestra;
    if (!task || meta?.leader !== true) continue;
    if (meta.generation !== fromGeneration) continue;
    if (task.chatId !== chatId || (task.threadId ?? 0) !== (threadId ?? 0)) continue;
    // Never replay started/continuation/cancelled operations or carry approvals across a generation change.
    if (task.quotaContinuation || task.resumeAfterRestart || task.loopRun || meta.superseded || meta.ownerApproval) continue;
    // Enforce privacy boundaries for the target provider.
    if (task.projectKey && !privacy.check({ project: task.projectKey, agent: toAgent }).ok) continue;
    if (task.projectKey && task.projectKey !== '_root' && !privacy.visibleTo({ viewerAgent: toAgent, project: task.projectKey })) continue;
    if (meta.sourceProject && !privacy.mayNotify({ leaderAgent: toAgent, project: meta.sourceProject })) continue;
    if (meta.returnProject && (!privacy.visibleTo({ viewerAgent: toAgent, project: meta.returnProject }) || !privacy.mayNotify({ leaderAgent: toAgent, project: meta.returnProject }))) continue;
    if (toPrivate && (task.audioPath || meta.voice || meta.shortcutId)) continue;
    // Deduplicate by task id, deliveryId and voice requestId.
    if (task.id != null) { if (seenIds.has(task.id)) continue; seenIds.add(task.id); }
    if (meta.deliveryId) { if (seenDeliveries.has(meta.deliveryId)) continue; seenDeliveries.add(meta.deliveryId); }
    if (meta.requestId) { if (seenRequests.has(meta.requestId)) continue; seenRequests.add(meta.requestId); }
    out.push({
      ...task,
      agentId: toAgent,
      ...(Object.hasOwn(task, 'agentIdOverride') ? { agentIdOverride: toAgent } : {}),
      explicitConvId: null,
      orchestra: { ...meta, generation: toGeneration },
    });
  }
  return out;
}

export function switchLeaderJob({
  leadKey, fromAgent, toAgent, fromGeneration, toGeneration, chatId, threadId = 0, privacy = openPrivacy,
  state, queues, activeJobs, startingJobs, limitHeld, drainingForRestart = false,
  save, releaseLimitHold, scheduleLimitSummary, stopActiveJob, startTask,
}) {
  const activeJob = activeJobs.get(leadKey) || null;
  const starting = startingJobs.has(leadKey);
  const startingTask = starting ? startingJobs.get?.(leadKey)?.task : null;
  const heldTask = limitHeld.get(leadKey) || null;
  const limitEntries = state.limitQueue?.entries || null;
  const hadLimitEntry = Boolean(limitEntries && Object.hasOwn(limitEntries, leadKey));
  const limitEntry = hadLimitEntry ? limitEntries[leadKey] : null;
  const hadQueueKey = queues.has(leadKey);
  const prevQueue = hadQueueKey ? [...queues.get(leadKey)] : null;
  const prevJob = state.jobs[leadKey];
  const hadHeld = limitHeld.has(leadKey);
  const prevActiveSteered = activeJob ? activeJob.steered : false;
  const prevActiveSteerTask = activeJob ? activeJob.steerTask : null;
  const prevActiveStopped = activeJob ? activeJob.stopped : false;

  const rawQueued = prevQueue ?? (Array.isArray(prevJob?.queued) ? prevJob.queued : []);
  const candidates = [];
  const unfinished = activeJob ? (!activeJob.finishing && !activeJob.stopped && redeliver(activeJob.task, true)) : startingTask ? redeliver(startingTask, false) : null;
  if (unfinished) candidates.push(unfinished);
  if (!activeJob && !starting && canCarryLimitHold(heldTask, limitEntry)) candidates.push(heldTask);
  // A worker's result paused halfway by the limit is still data the new leader has not seen.
  else if (!activeJob && !starting && heldTask?.originalPrompt) {
    const result = redeliver({ ...heldTask, quotaContinuation: false, prompt: heldTask.originalPrompt }, true, task => isDelivery(task) || isSignal(task));
    if (result) candidates.push(result);
  }
  if (activeJob?.steered && activeJob.steerTask) candidates.push(activeJob.steerTask);
  else if (!activeJob && !starting && prevJob?.steer) candidates.push(prevJob.steer);
  candidates.push(...rawQueued);

  const migrated = migrateLeaderQueue(candidates, { fromAgent, toAgent, fromGeneration, toGeneration, chatId, threadId, privacy });
  const busy = Boolean(activeJob || starting);
  const nextToStart = !busy && !drainingForRestart && migrated.length ? migrated[0] : null;
  const remaining = nextToStart ? migrated.slice(1) : migrated;

  if (remaining.length) queues.set(leadKey, [...remaining]);
  else queues.delete(leadKey);
  if (nextToStart || remaining.length) state.jobs[leadKey] = { active: nextToStart, queued: [...remaining] };
  else delete state.jobs[leadKey];
  if (hadHeld || hadLimitEntry) releaseLimitHold(leadKey);
  if (activeJob) {
    activeJob.steered = false;
    activeJob.steerTask = null;
    activeJob.stopped = true;
  }

  try {
    save();
  } catch (error) {
    if (hadQueueKey) queues.set(leadKey, prevQueue);
    else queues.delete(leadKey);
    if (prevJob !== undefined) state.jobs[leadKey] = prevJob;
    else delete state.jobs[leadKey];
    if (hadHeld) limitHeld.set(leadKey, heldTask);
    if (hadLimitEntry && limitEntries) limitEntries[leadKey] = limitEntry;
    if (activeJob) {
      activeJob.steered = prevActiveSteered;
      activeJob.steerTask = prevActiveSteerTask;
      activeJob.stopped = prevActiveStopped;
    }
    throw error;
  }

  if (hadHeld || hadLimitEntry) scheduleLimitSummary?.(500);
  if (activeJob) stopActiveJob(activeJob);
  else if (nextToStart) startTask(nextToStart);
  return { migrated: migrated.length, started: Boolean(nextToStart), releasedLimit: hadHeld || hadLimitEntry };
}
