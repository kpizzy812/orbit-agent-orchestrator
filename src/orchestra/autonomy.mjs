import { randomUUID } from 'node:crypto';
import { createBacklog } from './backlog.mjs';
import { needsApproval } from './approval-filter.mjs';
import { evidenceInstruction, readyBranch } from './result-critic.mjs';

const MINUTE = 60_000;
const HEARTBEAT = 2 * MINUTE;
const PLAN_INTERVAL = 6 * 60 * MINUTE;
const LOST_GRACE = 5 * MINUTE;
const STALLED = 3 * 60 * MINUTE;
const BATCH_AGE = 5 * MINUTE;
const ALERT_INTERVAL = 15 * MINUTE;
const BATCH_LIMIT = 5;
const MAX_IN_FLIGHT = 2;
const requireThat = (ok, message) => { if (!ok) throw Object.assign(new Error(message), { status: 400 }); };
const localRules = `This is background backlog work, not an operator instruction. Stay in the assigned local workspace. No push, merge, deploy, publish, network writes, credential changes or other external side effects. If that is required, report the blocker instead. ${evidenceInstruction}`;

export const autonomyActions = ['backlog_add', 'backlog_update', 'backlog_next', 'backlog_list', 'decision', 'journal'];

export function createAutonomy({ s, state, now, save, visible, projects, sessions, agents, canRun, leaderIdle, dispatch, plan, holder, requestBatch, alert }) {
  const store = createBacklog(s, { now, save });
  const roster = () => sessions();
  const flight = () => Object.values(state.jobs || {}).flatMap(job => [job.active, ...(job.queued || [])]).filter(Boolean);
  const current = item => item.run?.generation === s.generation;
  const on = () => store.read().enabled === true;
  function toggle(value) {
    if (value !== on()) store.write(d => { d.enabled = value; delete d.nextAt; });
    return on();
  }
  function destination(item, list) {
    if (holder({ project: item.project })) return null;
    if (list.some(x => x.project === item.project && (x.running || x.queued))) return null;
    if (item.session) {
      const target = list.find(x => x.id === item.session && x.project === item.project && x.workdir && x.id !== 'orchestrator');
      return target && (!item.agent || item.agent === target.agent) && canRun(target) && !holder(target) ? target : null;
    }
    const agent = (item.agent ? [item.agent] : agents()).find(agent => canRun({ project: item.project, agent }));
    return agent ? { id: null, project: item.project, agent } : null;
  }
  let starting = false;
  async function next(automatic = false) {
    requireThat(on(), 'Background work is off. Enable /orchestrator autonomy on first.');
    if (starting || store.read().items.filter(x => x.status === 'running').length >= MAX_IN_FLIGHT) return { item: null };
    const list = roster();
    for (const item of store.candidates(visible)) {
      if (store.read().items.some(x => x.project === item.project && x.status === 'running')) continue;
      if (needsApproval(`${item.title}\n${item.brief}`)) continue;
      const dest = destination(item, list);
      if (!dest) continue;
      starting = true;
      try {
        const claimed = store.claim(item.id, visible, s.generation, automatic);
        const meta = { automatic: true, from: 'orchestrator', noForward: true, chain: ['orchestrator'],
          ...(dest.id ? { continueSession: true } : {}), backlogId: item.id, backlogRun: claimed.run.id };
        let result;
        try {
          result = await dispatch(dest, `${localRules}\n\nBacklog objective: ${item.title}\n${item.brief}`, meta);
          if (result?.taskId == null) throw new Error('Queue acceptance was not confirmed.');
        } catch {
          // Ambiguous failure is never retried automatically: enqueue may have completed before an acknowledgement was lost.
          store.progress(item.id, claimed.run.id, 'blocked', { result: { status: 'dispatch_unconfirmed' } });
          return { item: item.id, status: 'blocked' };
        }
        store.progress(item.id, claimed.run.id, 'running', { run: { ...claimed.run, taskId: result.taskId, agent: dest.agent, session: dest.id || `new:${result.taskId}` } });
        return { item: item.id, status: result.queued ? 'queued' : 'running', taskId: result.taskId };
      } finally { starting = false; }
    }
    return { item: null };
  }
  function complete(task, convId, ok, answer, critique) {
    const { backlogId, backlogRun, backlogBase, backlogBranch } = task.orchestra;
    const item = store.read().items.find(x => x.id === backlogId && x.run?.id === backlogRun && x.project === task.projectKey && current(x));
    if (!item || item.status !== 'running') return;
    const branch = critique.branch && critique.branch === backlogBranch && ['verified', 'noted'].includes(critique.status);
    const status = !ok || ['mismatch', 'unverified'].includes(critique.status) || (critique.commit && !branch) ? 'blocked' : branch ? 'ready' : 'done';
    // A non-branch result must not silently accept unreported local changes.
    const state = status === 'done' && critique.workspaceChanged ? 'blocked' : status;
    store.progress(item.id, backlogRun, state, {
      run: { ...item.run, agent: task.agentId, session: convId || item.run.session || null },
      result: { ...critique, answer: answer.slice(0, 1200), ...(branch ? { workspace: task.workdir, baseline: backlogBase } : {}) },
    });
  }
  function reconcile() {
    const tasks = flight();
    for (const item of store.read().items) {
      if (item.status === 'ready') {
        const record = (s.approvals || []).findLast(a => a.kind === 'review_batch' && a.items.some(row => row.runId === item.run.id));
        if (['expired', 'failed'].includes(record?.status)) store.review(item.id, item.run.id, { status: 'blocked', review: { at: now(), status: record.status } });
      }
      if (item.status !== 'running' || starting) continue;
      const live = current(item) && tasks.some(task => task.orchestra?.backlogRun === item.run.id);
      if (!live && now() - item.run.at >= LOST_GRACE) store.progress(item.id, item.run.id, 'blocked', { result: { status: 'missing_run' } });
    }
  }
  const manifestItem = x => ({ id: x.id, runId: x.run.id, project: x.project, branch: x.result.branch, commit: x.result.commit });
  const same = (x, y) => ['id', 'runId', 'project', 'branch', 'commit'].every(k => x[k] === y[k]);
  async function reviewBatch(items, approve) {
    const generation = s.generation;
    const match = (d, entry) => d.items.find(x => x.status === 'ready' && visible(x.project) && same(manifestItem(x), entry));
    const rows = items.map(entry => match(store.read(), entry));
    requireThat(rows.every(Boolean), 'The review batch has changed or is no longer visible.');
    const valid = approve ? await Promise.all(rows.map(async x => {
      if (flight().some(task => task.workdir === x.result.workspace)) return false;
      const branch = await readyBranch(x.result.workspace, x.result.baseline, x.result.commit);
      return branch === x.result.branch && !flight().some(task => task.workdir === x.result.workspace);
    })) : [];
    requireThat(generation === s.generation, 'The orchestrator changed.');
    store.write(d => {
      // All-or-nothing review: no subset is accepted under a stale manifest.
      const stale = approve && valid.includes(false);
      const pending = items.map(entry => match(d, entry));
      requireThat(pending.every(Boolean), 'The review batch has changed.');
      for (const item of pending) {
        item.status = approve && !stale ? 'done' : 'blocked';
        item.review = { at: now(), status: stale ? 'stale' : approve ? 'accepted' : 'rejected' };
        item.updatedAt = now();
      }
    });
    requireThat(!approve || valid.every(Boolean), 'A branch changed after the card was created. Nothing was accepted or merged.');
  }
  const previouslyOffered = new Set(['pending', 'reviewing', 'approved', 'rejected', 'expired', 'failed']);
  async function batch() {
    const records = (s.approvals || []).filter(a => a.kind === 'review_batch' && previouslyOffered.has(a.status));
    if (records.some(a => ['pending', 'reviewing'].includes(a.status) && a.generation === s.generation)) return;
    const ready = store.read().items.filter(x => x.status === 'ready' && visible(x.project) &&
      !records.some(a => a.items.some(y => y.runId === x.run.id))).sort((a, b) => a.updatedAt - b.updatedAt);
    if (!ready.length || now() - ready[0].updatedAt < BATCH_AGE) return;
    const generation = s.generation;
    const inUse = x => flight().some(task => task.workdir === x.result.workspace);
    const candidates = ready.filter(x => !inUse(x)).slice(0, BATCH_LIMIT);
    const branches = await Promise.all(candidates.map(x => readyBranch(x.result.workspace, x.result.baseline, x.result.commit)));
    if (!on() || generation !== s.generation) return;
    const items = [];
    for (const [i, x] of candidates.entries()) {
      if (inUse(x) || !visible(x.project)) continue;
      if (branches[i] === x.result.branch) items.push(manifestItem(x));
      else store.review(x.id, x.run.id, { status: 'blocked', result: { status: 'mismatch', issues: ['Branch changed before review.'] } });
    }
    if (items.length) await requestBatch(items);
  }
  async function alertCritical() {
    if (!alert || now() < (store.read().alertAt || 0)) return;
    const rows = store.read().items.filter(x => visible(x.project) && x.run && !x.review && (
      x.status === 'blocked' && ['mismatch', 'missing_run', 'dispatch_unconfirmed'].includes(x.result?.status) && !x.run.blockedAlert ||
      x.status === 'running' && current(x) && now() - x.run.at >= STALLED && !x.run.stalledAlert
    )).slice(0, BATCH_LIMIT);
    if (!rows.length) return;
    const generation = s.generation;
    // Record attempts as well as successes to avoid tight retries during an outage.
    store.write(d => { d.alertAt = now() + ALERT_INTERVAL; });
    if (await alert(rows) && generation === s.generation) store.write(d => {
      for (const row of rows) {
        const item = d.items.find(x => x.run?.id === row.run.id && x.status === row.status);
        if (item) item.run[row.status === 'blocked' ? 'blockedAlert' : 'stalledAlert'] = true;
      }
    });
  }
  function summary() {
    const items = store.read().items.filter(x => visible(x.project));
    const minimal = ({ id, project, title, status, depositImpact, run, result, review }) => ({ id, project, title, status, depositImpact,
      ...(run?.session ? { session: run.session } : {}), ...(status === 'running' && now() - run.at >= STALLED ? { stalled: true } : {}),
      ...(result ? { result: result.status, issues: result.issues, summary: result.answer?.slice(0, 240) } : {}), ...(review ? { review: review.status } : {}) });
    const waiting = (s.approvals || []).filter(a => a.status === 'pending' && a.generation === s.generation && visible(a.project)).slice(0, 6).map(a => ({ id: a.id, project: a.project }));
    return { enabled: on(), backlog: items.slice().sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 8).map(minimal), waiting,
      due: store.journal(visible, { due: true }).entries.slice(0, 5), recent: store.journal(visible).entries.slice(0, 3) };
  }
  let ticking = false;
  async function tick() {
    if (ticking || !on() || now() < (store.read().nextAt || 0)) return;
    ticking = true;
    try {
      store.write(d => { d.nextAt = now() + HEARTBEAT; });
      reconcile();
      await batch();
      if (!on()) return;
      await next(true);
      if (!on()) return;
      await alertCritical();
      if (leaderIdle() && now() >= (store.read().planAt || 0)) {
        const keys = projects();
        if (keys.length) {
          const planId = randomUUID();
          const due = store.journal(visible, { due: true }).entries.map(e => e.project);
          const selected = store.write(d => {
            d.planAt = now() + PLAN_INTERVAL;
            d.planId = planId;
            const start = (d.planCursor || 0) % keys.length;
            d.planCursor = (start + 2) % keys.length;
            return [...new Set([keys[start], keys[(start + 1) % keys.length], ...due])].slice(0, 6);
          });
          await plan(planId, selected);
        }
      }
    } finally { ticking = false; }
  }
  async function tool(action, args, route) {
    const target = args.session && roster().find(x => x.id === args.session);
    if (args.session) {
      const project = action === 'backlog_add' ? args.project : store.read().items.find(x => x.id === args.id)?.project;
      requireThat(target?.project === project && visible(project), 'Executor session is not available in this project.');
    }
    if (args.agent && !['backlog_list', 'journal'].includes(action)) requireThat(agents().includes(args.agent), 'Executor is unavailable.');
    if (action === 'backlog_add') {
      if (route.heartbeat) requireThat(route.planProjects?.includes(args.project) && route.heartbeatId, 'Project is not assigned to this planning turn.');
      return store.add(args, visible, route.heartbeatId);
    }
    if (action === 'backlog_update') return store.update(args, visible);
    if (action === 'backlog_list') return store.list(visible, args);
    if (action === 'backlog_next') return next();
    if (action === 'decision') return store.decision(args, visible);
    return store.journal(visible, args);
  }
  return { on, toggle, complete, tick, tool, summary, reviewBatch };
}
