import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { git } from '../agents/safe-git.mjs';
import { createBacklog, triageOf } from './backlog.mjs';
import { guardCategory } from './autonomy-guard.mjs';
import { evidenceInstruction, readyBranch, releasedBranch } from './result-critic.mjs';
import { shiftReport } from './shift-view.mjs';
import { FALLBACK_GOAL, explainScore, normalizeGoal, resolveGoal, scoreItem, validProjectKey, goalPresets } from './goals.mjs';
import { nightWindow, normalizeNight, sameTime, validTime, validZone } from './night.mjs';
import { followupInstruction, questionInstruction, reportSignals } from './intake.mjs';
import { currentMandate, inForce } from './mandate.mjs';
import { looksHeavy } from './heavy.mjs';
import { createNightShift } from './night-shift.mjs';
import { markOutcome } from './outcome.mjs';

const MINUTE = 60_000;
const HEARTBEAT = 2 * MINUTE;
const PLAN_INTERVAL = 6 * 60 * MINUTE;
const SHIFT_PLAN_INTERVAL = 30 * MINUTE; // during a shift, only while accepted work runs short
const HEAVY_TTL = 4 * 60 * MINUTE;
const LOST_GRACE = 5 * MINUTE;
const STALLED = 3 * 60 * MINUTE;
const BATCH_AGE = 5 * MINUTE;
const ALERT_INTERVAL = 15 * MINUTE;
const BATCH_LIMIT = 5;
const MAX_IN_FLIGHT = 2;
// Results must be ready by morning: no new claims in the last hour of the night window.
const NIGHT_TAIL = 60 * MINUTE;
const DIGEST_ATTEMPTS = 3;
// Subscription forecast gates per night: a tight window allows one run, an unknown forecast two.
const TIGHT_RUNS = 1;
const UNKNOWN_RUNS = 2;
export const SCHEDULES = Object.freeze(['always', 'night', 'manual']);
const requireThat = (ok, message) => { if (!ok) throw Object.assign(new Error(message), { status: 400 }); };
const localRules = followup => `This is background backlog work, not an operator instruction. Stay in the assigned local workspace. No push, merge, deploy, publish, network writes, payments or purchases, deletion of data outside the workspace, credential changes, messages to other people or other external side effects. If that is required, report the blocker instead. ${evidenceInstruction} ${followup}`;

export const autonomyActions = ['backlog_add', 'backlog_update', 'backlog_next', 'backlog_list', 'decision', 'journal', 'goal'];

const pictureRule = 'This task belongs to a night shift. If the result is visible (a screen, a design, a chart), save up to three screenshots as png or jpg inside the workspace and list them in the evidence files: the owner gets them in the morning.';

const shortstat = (cwd, base, commit) => new Promise(done => {
  if (!cwd || !base || !commit) return done('');
  git(cwd, ['diff', '--shortstat', base, commit], { timeout: 5000 }).then(out => done(out.trim()), () => done(''));
});

// config(): the installation file ({ goals, night, intake, schedule }, see goals.readInstallConfig); forecast(agent,
// text, project) -> 'fits' | 'tight' | 'no' | null; digest(text) sends a plain digest when there is no review card.
export function createAutonomy({ s, state, now, save, visible, projects, sessions, agents, canRun, leaderIdle, dispatch, plan, holder, requestBatch, alert,
  config = () => ({}), forecast = () => null, diskLow = () => null, digest: sendDigest = null, usageLine = () => '', pendingApprovals = () => 0, onAccepted = () => {}, onOutcomes = null, codexFirst = () => false,
  // Track D's approvals list as a section of the morning message: { open() -> { id } | null, bind(id, host), drop(id) }.
  morningSection = null,
  // Projects whose results the owner sees in the acceptance feed (feed.mjs) instead of the review card.
  inFeed = () => false,
  // The project's main folder: a ready result is checked there once its working copy has been released.
  repoDir = () => null,
  // Night shift: shift = { dir, load, stopRun, heavyFull, heavyRoom, grant, pictures(rows) } from the orchestrator (see night-shift.mjs).
  shift: host = {} }) {
  const released = x => !existsSync(x.result.workspace) && repoDir(x.project);
  const verifiedBranch = x => (released(x)
    ? releasedBranch(repoDir(x.project), x.result.branch, x.result.baseline, x.result.commit)
    : readyBranch(x.result.workspace, x.result.baseline, x.result.commit));
  const changes = x => shortstat(released(x) || x.result.workspace, x.result.baseline, x.result.commit);
  const fileGoals = () => config()?.goals || {};
  const goalOf = project => resolveGoal(project, { state: store.read().goals || {}, file: fileGoals() });
  const store = createBacklog(s, { now, save, scoreOf: item => scoreItem(item, goalOf(item.project)).score, onOutcomes });
  const roster = () => sessions();
  const flight = () => Object.values(state.jobs || {}).flatMap(job => [job.active, ...(job.queued || [])]).filter(Boolean);
  // A run belongs to the mandate, not to one leader: a new provider does not cancel background work (mandate.mjs).
  const current = item => Boolean(item.run && inForce(s, { generation: item.run.generation }));
  const enabled = () => store.read().enabled === true;
  const on = () => enabled() || shift.holding();
  const schedule = () => store.read().schedule || config()?.schedule || 'always';
  const night = () => normalizeNight({ ...(config()?.night || {}), ...(store.read().night || {}) });
  // reports: true collects next steps, risks and remarks from every report as well; by default only questions for the owner.
  const intake = () => ({ reports: false, checks: true, ...(config()?.intake || {}) });
  const nightNow = () => schedule() === 'night' ? nightWindow(now(), night()) : null;
  function toggle(value) {
    if (!value) shift.cancel(); // off means off, for the shift too
    if (value !== enabled()) store.write(d => { d.enabled = value; delete d.nextAt; });
    return on();
  }
  // The night that has already ended when night mode is switched on does not get a digest.
  function setSchedule(mode, { from, to, tz } = {}) {
    requireThat(SCHEDULES.includes(mode), 'Expected always, night or manual.');
    requireThat((from === undefined || validTime(from)) && (to === undefined || validTime(to)) && (tz === undefined || validZone(tz)), 'Expected HH:MM-HH:MM and a known time zone such as Europe/Berlin.');
    requireThat(from === undefined || to === undefined || !sameTime(from, to), 'The night window must not be empty.');
    store.write(d => {
      d.schedule = mode;
      if (from !== undefined || to !== undefined || tz !== undefined) d.night = { ...(d.night || {}), ...(from ? { from } : {}), ...(to ? { to } : {}), ...(tz ? { tz } : {}) };
      if (mode === 'night') {
        const w = nightWindow(now(), normalizeNight({ ...(config()?.night || {}), ...(d.night || {}) }));
        if (!w.inside && d.digest?.key !== w.key) d.digest = { key: w.key, attempts: 0, sent: true, skipped: true };
        d.digestSince ??= now();
      }
      d.nextAt = 0;
    });
    store.note({ kind: 'schedule', project: null, text: `Schedule: ${mode}`, why: mode === 'night' ? `Night ${night().from}-${night().to} ${night().tz}` : undefined });
    return { schedule: schedule(), night: night() };
  }
  function setGoal(project, input) {
    requireThat(validProjectKey(project) && (project === '*' || visible(project)), 'Project not available to the orchestrator.');
    // Changing one field (e.g. weight) keeps the rest of the current goal unless a new type is given.
    const current = input.type === undefined && project !== '*' ? goalOf(project) : input.type === undefined ? resolveGoal('*', { state: store.read().goals || {}, file: fileGoals() }) : null;
    const base = current && current !== FALLBACK_GOAL ? Object.fromEntries(Object.entries(current).filter(([k]) => !['source', 'updatedAt'].includes(k))) : {};
    const { goal } = normalizeGoal({ ...base, ...input }, { strict: true, source: 'owner', now });
    store.write(d => { d.goals = { ...(d.goals || {}), [project]: goal }; });
    store.note({ kind: 'goal', project: project === '*' ? null : project, text: `Goal ${goal.type}: ${goal.metric}`, why: `target ${goal.target} in ${goal.horizonDays} days, weight ${goal.weight}` });
    return goal;
  }
  const goalsView = () => {
    // Projects with an explicit goal or backlog rows; everything else uses the default.
    const keys = [...new Set([...Object.keys(store.read().goals || {}), ...Object.keys(fileGoals()), ...store.read().items.map(x => x.project)])]
      .filter(k => k !== '*' && visible(k)).slice(0, 50);
    return { default: resolveGoal('*', { state: store.read().goals || {}, file: fileGoals() }), projects: Object.fromEntries(keys.map(k => [k, goalOf(k)])) };
  };
  const ordered = list => (codexFirst() && list.includes('codex') ? ['codex', ...list.filter(x => x !== 'codex')] : list);
  function destination(item, list) {
    if (holder({ project: item.project })) return null;
    if (list.some(x => x.project === item.project && (x.running || x.queued))) return null;
    if (item.session) {
      const target = list.find(x => x.id === item.session && x.project === item.project && x.workdir && x.id !== 'orchestrator');
      return target && (!item.agent || item.agent === target.agent) && canRun(target) && !holder(target) ? target : null;
    }
    const agent = (item.agent ? [item.agent] : ordered(agents())).find(agent => canRun({ project: item.project, agent }));
    return agent ? { id: null, project: item.project, agent } : null;
  }
  // Night budget: runs per night, the last-hour tail, and the subscription forecast per executor.
  function nightGate(automatic) {
    if (!automatic) return { ok: true };
    const mode = schedule();
    if (mode === 'manual') return { ok: false, reason: 'manual schedule' };
    if (mode !== 'night') return { ok: true };
    const policy = night();
    const w = nightWindow(now(), policy);
    if (!w.inside) return { ok: false, reason: 'outside the night window' };
    const end = nightWindow(now() + NIGHT_TAIL, policy);
    if (!end.inside || end.key !== w.key) return { ok: false, reason: 'last hour of the night window' };
    const runs = store.read().nightRuns?.key === w.key ? store.read().nightRuns : { key: w.key, runs: 0, tight: 0, unknown: 0 };
    if (runs.runs >= policy.maxRuns) return { ok: false, reason: `night budget used (${runs.runs}/${policy.maxRuns})` };
    return { ok: true, key: w.key, runs, policy };
  }
  function budgetFor(dest, item, gate) {
    if (!gate.key) return { ok: true };
    const verdict = forecast(dest.agent, `${item.title}\n${item.brief}`, item.project);
    if (verdict === 'no') return { ok: false, reason: 'subscription window has no room' };
    if (verdict === 'tight' && gate.runs.tight >= TIGHT_RUNS) return { ok: false, reason: 'subscription window is tight' };
    if (verdict !== 'fits' && verdict !== 'tight' && gate.runs.unknown >= UNKNOWN_RUNS) return { ok: false, reason: 'subscription forecast unknown' };
    return { ok: true, verdict };
  }
  let starting = false, startingRun = null;
  const heavyRuns = (asleep = new Set()) => store.read().items.filter(x => x.status === 'running' && x.run?.heavy && !asleep.has(x.run.id) &&
    now() - (x.run.wokeAt || x.run.at) < HEAVY_TTL).length;
  const isHeavyRun = runId => store.read().items.some(x => x.status === 'running' && x.run?.id === runId && x.run.heavy);
  // Where a task of the shift runs: in a session of its own beside others of the project, on the account the pace chose,
  // or on another agent while the floor is not reached.
  function shiftPlace(item, list, plan) {
    if (holder({ project: item.project })) return { reason: 'waits for your approval' };
    const target = item.session ? list.find(x => x.id === item.session && x.project === item.project && x.workdir && x.id !== 'orchestrator') : null;
    if (item.session && (!target || target.running || target.queued || holder(target) || (item.agent && item.agent !== target.agent))) return { reason: 'its session is busy' };
    const { seat } = plan;
    const wanted = target ? [target.agent] : item.agent ? [item.agent] : ordered([...new Set(['claude', ...agents()])].filter(x => agents().includes(x)));
    for (const agent of wanted) {
      const paced = agent === 'claude' && (seat.account || seat.wait);
      if (paced ? !seat.account || !canRun({ project: item.project, agent, reserve: seat.reserve }) : !plan.others || !canRun({ project: item.project, agent })) continue;
      return { dest: target || { id: null, project: item.project, agent }, meta: paced ? (seat.reserve ? { preferReserve: true } : { paceAccount: seat.account }) : {} };
    }
    return { reason: null };
  }
  async function next(automatic = false, plan = null) {
    requireThat(on(), 'Background work is off. Enable /orchestrator autonomy on first.');
    if (starting || (!plan && store.read().items.filter(x => x.status === 'running').length >= MAX_IN_FLIGHT)) return { item: null };
    const low = diskLow(); // every run needs its own worktree: the items stay in the backlog until there is room
    if (low) return { item: null, reason: low };
    const gate = plan ? { ok: true } : nightGate(automatic);
    if (!gate.ok) return { item: null, reason: gate.reason };
    const list = roster();
    const busy = project => store.read().items.filter(x => x.project === project && x.status === 'running').length;
    // The shift spreads over the projects: the least busy one first, inside a project by expected impact.
    const queue = plan ? store.candidates(visible).filter(x => plan.covers(x.project)).map((item, i) => ({ item, i, busy: busy(item.project) })).sort((a, b) => a.busy - b.busy || a.i - b.i).map(x => x.item) : store.candidates(visible);
    let reason;
    for (const item of queue) {
      if (!plan && busy(item.project)) continue;
      const category = guardCategory(`${item.title}\n${item.brief}`);
      if (category) { store.guard(item.id, category); continue; }
      const goal = goalOf(item.project);
      const parts = scoreItem(item, goal);
      if (automatic && goal.weight <= 0) { store.skip(item.id, 'project weight is 0'); continue; }
      const minScore = gate.policy?.minScore ?? night().minScore;
      if (automatic && minScore > 0 && parts.value < minScore) { store.skip(item.id, `expected value ${parts.value} is below the minimum ${minScore}`); continue; }
      const heavy = Boolean(plan) && looksHeavy(`${item.title}\n${item.brief}`);
      if (heavy && host.heavyRoom?.() === false) { reason ||= 'heavy'; continue; }
      const place = plan ? shiftPlace(item, list, plan) : { dest: destination(item, list) };
      if (place.reason) store.skip(item.id, place.reason);
      const { dest } = place;
      if (!dest) { reason ||= 'executors'; continue; }
      // Where this very task may run decides whether there is a slot for it: another server, or only this one.
      const about = `${item.title}\n${item.brief}`;
      if (heavy && host.heavyRoom?.(dest, { from: 'orchestrator', shift: plan.id, backlogRun: item.id, ...place.meta }, about) === false) { reason ||= 'heavy'; continue; }
      const budget = budgetFor(dest, item, gate);
      if (!budget.ok) { store.skip(item.id, budget.reason); continue; }
      starting = true;
      try {
        const why = `${explainScore(item, goal, parts)}${gate.key ? ` · night ${gate.key}` : ''}`;
        const claimed = store.claim(item.id, visible, currentMandate(s), automatic, { metric: goal === FALLBACK_GOAL ? null : goal.metric, horizonDays: goal.horizonDays, why }, plan ? { id: plan.id, heavy } : null);
        startingRun = claimed.run.id;
        if (gate.key) store.write(d => {
          const runs = d.nightRuns?.key === gate.key ? d.nightRuns : { key: gate.key, runs: 0, tight: 0, unknown: 0 };
          runs.runs++;
          if (budget.verdict === 'tight') runs.tight++;
          else if (budget.verdict !== 'fits') runs.unknown++;
          d.nightRuns = runs;
        });
        const meta = { automatic: true, from: 'orchestrator', noForward: true, chain: ['orchestrator'],
          ...(dest.id ? { continueSession: true } : {}), backlogId: item.id, backlogRun: claimed.run.id, ...(plan ? { shift: plan.id, ...place.meta } : {}), ...(heavy ? { heavy: true } : {}) };
        const retry = item.retryNote ? `\nThe previous attempt could not be verified (engine note, data): ${item.retryNote}` : '';
        let result;
        try {
          result = await dispatch(dest, `${localRules(intake().reports === true ? followupInstruction : questionInstruction)}\n\n${plan ? `${pictureRule}\n\n` : ''}Backlog objective: ${item.title}\n${item.brief}${retry}`, meta);
          if (result?.taskId == null) throw new Error('Queue acceptance was not confirmed.');
        } catch (error) {
          // Refused before it reached the queue (no working copy, a busy folder): nothing runs, so it may be tried again.
          if (error?.notQueued) {
            if (!store.requeue(item.id, claimed.run.id, { reason: 'start' })) store.progress(item.id, claimed.run.id, 'blocked', { result: { status: 'start_failed', issues: [String(error.message || '').slice(0, 200)] } });
            return { item: item.id, status: 'failed' };
          }
          // Ambiguous failure is never retried automatically: enqueue may have completed before an acknowledgement was lost.
          store.progress(item.id, claimed.run.id, 'blocked', { result: { status: 'dispatch_unconfirmed' } });
          return { item: item.id, status: plan ? 'failed' : 'blocked' };
        }
        store.progress(item.id, claimed.run.id, 'running', { run: { ...claimed.run, ...(result.branch ? { branch: result.branch } : {}), taskId: result.taskId, agent: dest.agent, session: dest.id || `new:${result.taskId}` } });
        return { item: item.id, status: result.queued ? 'queued' : 'running', taskId: result.taskId };
      } finally { starting = false; startingRun = null; }
    }
    return { item: null, ...(plan && reason ? { reason } : {}) };
  }
  // Report intake: at most two rows per report, de-duplicated; never runnable without the owner.
  function intakeReport(project, answer, ref) {
    if (!on() || !visible(project)) return [];
    const questions = intake().reports !== true;
    return reportSignals(answer, 2, { questions }).map(x => store.ingest({ kind: 'report', question: questions, project, title: x.text, brief: x.brief || x.text, about: x.kind, recommend: x.recommend, ref }, visible));
  }
  // Once, by the owner's command: what was collected from reports before goes, the full list is written to a file first.
  function cleanup() {
    const rows = store.leftovers();
    if (!rows.length) return { count: 0, file: null };
    requireThat(host.dir, 'There is no data folder for the list.');
    const id = `proposals-${new Date(now()).toISOString().replace(/[:.]/g, '-')}`, folder = join(host.dir, 'backlog-cleanup'), file = join(folder, `${id}.json`);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    writeFileSync(file, `${JSON.stringify(rows, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    return { count: store.retire(rows.map(x => x.id), id), file };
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
    store.note({ kind: state, project: item.project, itemId: item.id, text: item.title, why: state === 'blocked' ? `Result: ${critique.status}${critique.issues?.length ? ` (${critique.issues.slice(0, 2).join('; ')})` : ''}` : state === 'ready' ? `Verified branch ${critique.branch}` : 'Finished without a branch' });
    // Same-item retry only when the critic rejected the evidence; the CLI failing or ambiguous states are reported.
    if (state === 'blocked' && ok && ['mismatch', 'unverified'].includes(critique.status) && intake().checks !== false) store.retry(item.id, backlogRun, critique.issues);
    intakeReport(item.project, answer, `run:${backlogRun}`);
    void shift.pump(); // the next accepted task follows at once
  }
  // Stopped by the owner, or taken over with a message of his own, before there was a result: not a lost session to start again.
  function dropped(meta) {
    store.progress(meta.backlogId, meta.backlogRun, 'blocked', { result: { status: 'stopped' } });
  }
  // The leader never learns the name of a project that became private during the shift.
  const shiftView = () => { const v = shift.view(); return v.projects ? { ...v, projects: v.projects.filter(visible) } : v; };
  function reconcile() {
    const tasks = flight();
    for (const item of store.read().items) {
      if (item.status === 'ready') {
        const record = (s.approvals || []).findLast(a => a.kind === 'review_batch' && a.items.some(row => row.runId === item.run.id));
        const row = record ? record.items.findIndex(x => x.runId === item.run.id) : -1;
        const failedRow = record?.rows?.[row] === 'failed';
        if (['expired', 'failed'].includes(record?.status) || failedRow) store.review(item.id, item.run.id, { status: 'blocked', review: { at: now(), status: failedRow ? 'failed' : record.status } });
      }
      if (item.status !== 'running' || item.run.id === startingRun) continue;
      const live = current(item) && tasks.some(task => task.orchestra?.backlogRun === item.run.id);
      // A stopped process still needs seconds to close and to report: it is not lost.
      if (live || host.closing?.(item.run.id) || now() - item.run.at < LOST_GRACE) continue;
      if (shift.active() && item.shift === shift.id() && current(item) && shift.restart(item, 'lost')) continue;
      store.progress(item.id, item.run.id, 'blocked', { result: { status: 'missing_run' } });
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
      const branch = await verifiedBranch(x);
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
        if (!stale) markOutcome(item, approve ? 'accepted' : 'discarded', { at: item.review.at });
        item.updatedAt = now();
      }
    });
    requireThat(!approve || valid.every(Boolean), 'A branch changed after the card was created. Nothing was accepted or merged.');
    for (const row of rows) store.note({ kind: approve ? 'accepted' : 'rejected', project: row.project, itemId: row.id, text: row.title, why: 'Owner review' });
    if (approve) { try { onAccepted(items.map(x => ({ ...x }))); } catch {} }
  }
  const previouslyOffered = new Set(['pending', 'reviewing', 'approved', 'rejected', 'expired', 'failed']);
  const offeredRecords = () => (s.approvals || []).filter(a => a.kind === 'review_batch' && (previouslyOffered.has(a.status) || a.closed));
  const openReview = () => offeredRecords().some(a => ['pending', 'reviewing'].includes(a.status) && a.generation === s.generation);
  // Ready rows not yet offered on any card, oldest first.
  const unoffered = () => {
    const records = offeredRecords();
    return store.read().items.filter(x => x.status === 'ready' && visible(x.project) && !inFeed(x.project) &&
      !records.some(a => a.items.some(y => y.runId === x.run.id))).sort((a, b) => a.updatedAt - b.updatedAt);
  };
  // Verified against their branches; a changed branch is blocked instead of offered.
  async function readyRows() {
    const inUse = x => flight().some(task => task.workdir === x.result.workspace);
    const candidates = unoffered().filter(x => !inUse(x)).slice(0, BATCH_LIMIT);
    const branches = await Promise.all(candidates.map(verifiedBranch));
    const rows = [];
    for (const [i, x] of candidates.entries()) {
      if (inUse(x) || !visible(x.project)) continue;
      if (branches[i] === x.result.branch) rows.push(x);
      else store.review(x.id, x.run.id, { status: 'blocked', result: { status: 'mismatch', issues: ['Branch changed before review.'] } });
    }
    return rows;
  }
  async function batch() {
    if (openReview()) return;
    const oldest = unoffered()[0];
    if (!oldest || now() - oldest.updatedAt < BATCH_AGE) return;
    const generation = s.generation;
    const rows = await readyRows();
    if (!on() || generation !== s.generation) return;
    if (rows.length) await requestBatch(rows.map(manifestItem));
  }
  function alertRows() {
    return store.read().items.filter(x => visible(x.project) && x.run && !x.review && (
      x.status === 'blocked' && ['mismatch', 'missing_run', 'dispatch_unconfirmed'].includes(x.result?.status) && !x.run.blockedAlert && !(x.shift && x.shift === shift.id() && (shift.active() || shift.pending())) ||
      x.status === 'running' && current(x) && now() - x.run.at >= STALLED && !x.run.stalledAlert
    )).slice(0, BATCH_LIMIT);
  }
  function markAlerted(rows) {
    store.write(d => {
      for (const row of rows) {
        const item = d.items.find(x => x.run?.id === row.run.id && x.status === row.status);
        if (item) item.run[row.status === 'blocked' ? 'blockedAlert' : 'stalledAlert'] = true;
      }
    });
  }
  async function alertCritical() {
    if (!alert || now() < (store.read().alertAt || 0)) return;
    const rows = alertRows();
    if (!rows.length) return;
    const generation = s.generation;
    // Record attempts as well as successes to avoid tight retries during an outage.
    store.write(d => { d.alertAt = now() + ALERT_INTERVAL; });
    if (await alert(rows) && generation === s.generation) markAlerted(rows);
  }
  // Morning digest (night schedule): one message per night, only when there is something to accept or decide.
  // Ready branches ride on a regular review_batch record, so the digest is the review card itself.
  let digesting = false;
  async function morning() {
    const w = nightNow();
    if (!w || w.inside || !w.key || digesting) return;
    const sent = store.read().digest;
    if (sent?.key === w.key && (sent.sent || (sent.attempts || 0) >= DIGEST_ATTEMPTS)) return;
    digesting = true;
    try {
      // A restart after the card was stored but before the digest was marked: do not send a second one.
      const existing = (s.approvals || []).findLast(a => a.kind === 'review_batch' && a.digest?.key === w.key && a.generation === s.generation);
      if (existing) {
        store.write(d => { d.digest = { key: w.key, attempts: 1, sent: true, recordId: existing.id }; d.digestSince = now(); });
        return;
      }
      const generation = s.generation;
      const since = store.read().digestSince || now() - 86_400_000;
      const mine = x => visible(x.project);
      const items = store.read().items.filter(mine);
      const done = items.filter(x => x.status === 'done' && x.run?.automatic && !x.review && x.updatedAt > since);
      const owner = items.filter(x => triageOf(x) === 'owner' && x.status === 'todo');
      const blocked = items.filter(x => x.status === 'blocked' && x.updatedAt > since);
      const proposals = items.filter(x => triageOf(x) === 'proposed' && x.status === 'todo');
      const waiting = pendingApprovals();
      const rows = openReview() ? [] : await readyRows();
      if (generation !== s.generation || !on()) return;
      const stats = await Promise.all(rows.map(changes));
      const decide = owner.length + blocked.length + waiting;
      const ran = store.read().nightRuns?.key === w.key ? store.read().nightRuns.runs : 0;
      const finish = (fields) => store.write(d => {
        d.digest = { key: w.key, attempts: (d.digest?.key === w.key ? d.digest.attempts || 0 : 0) + 1, ...fields };
        if (fields.sent) d.digestSince = now();
      });
      if (!rows.length && !decide && !proposals.length) {
        finish({ sent: true, silent: true });
        store.note({ kind: 'digest', project: null, text: `Night ${w.key}: nothing to accept or decide`, why: `${ran} run(s), ${done.length} finished` });
        return;
      }
      const digest = {
        key: w.key, runs: ran,
        done: done.slice(0, 5).map(x => ({ project: x.project, title: x.title.slice(0, 120), result: (x.result?.answer || '').replace(/\s+/g, ' ').slice(0, 140) })),
        ready: rows.map((x, i) => ({ project: x.project, title: x.title.slice(0, 120), stat: stats[i] || '' })),
        owner: owner.slice(0, 5).map(x => ({ project: x.project, title: x.title.slice(0, 120), guard: x.guard || null })),
        blocked: blocked.slice(0, 5).map(x => ({ project: x.project, title: x.title.slice(0, 120), reason: x.result?.status || x.review?.status || 'blocked' })),
        held: alertRows().length, waiting, proposals: proposals.length, usage: String(usageLine() || '').slice(0, 300),
        counts: { done: done.length, owner: owner.length, blocked: blocked.length },
      };
      // One morning message: the waiting approvals (track D) ride on this digest instead of a list of their own.
      let section = null;
      try { section = morningSection?.open?.() || null; } catch { section = null; }
      if (section?.id) { digest.section = section.id; digest.waiting = 0; }
      let ok = false;
      try {
        if (rows.length) {
          const record = await requestBatch(rows.map(manifestItem), { digest });
          ok = Boolean(record?.id);
          if (ok) finish({ sent: true, recordId: record.id });
          if (ok && section?.id) { try { await morningSection.bind?.(section.id, { recordId: record.id }); } catch {} }
        } else if (sendDigest) {
          // The bot binds the section to the message it sent (it knows the message id).
          ok = Boolean(await sendDigest(digest));
          if (ok) finish({ sent: true });
        }
      } catch { ok = false; }
      if (!ok && section?.id) { try { morningSection.drop?.(section.id); } catch {} }
      if (!ok) finish({ sent: false });
      else {
        // Alerts held overnight are part of the digest now.
        markAlerted(alertRows());
        store.note({ kind: 'digest', project: null, text: `Night ${w.key}: ${rows.length} ready, ${decide} to decide, ${proposals.length} proposals`, why: `${ran} run(s), ${done.length} finished` });
      }
    } finally { digesting = false; }
  }
  function view(project) {
    const items = store.read().items.filter(x => visible(x.project) && (!project || x.project === project));
    const runnable = store.candidates(visible).filter(x => !project || x.project === project);
    const score = x => scoreItem(x, goalOf(x.project)).score;
    const w = nightNow();
    const runs = store.read().nightRuns;
    return {
      enabled: on(), schedule: schedule(), ...(shift.holding() || shift.view().reserve ? { shift: shiftView() } : {}),
      ...(schedule() === 'night' ? { night: { ...night(), inside: Boolean(w?.inside), runs: runs?.key === w?.key ? runs.runs : 0 } } : {}),
      counts: {
        todo: items.filter(x => x.status === 'todo' && triageOf(x) === 'accepted').length,
        proposed: items.filter(x => x.status === 'todo' && triageOf(x) === 'proposed').length,
        owner: items.filter(x => x.status === 'todo' && triageOf(x) === 'owner').length,
        running: items.filter(x => x.status === 'running').length,
        ready: items.filter(x => x.status === 'ready').length,
        blocked: items.filter(x => x.status === 'blocked').length,
        done7d: items.filter(x => x.status === 'done' && now() - x.updatedAt < 7 * 86_400_000).length,
      },
      next: runnable.slice(0, 5).map(x => ({ id: x.id, project: x.project, title: x.title, score: score(x) })),
    };
  }
  // Track D waits for this morning message instead of sending its own list: true while night mode is on and
  // the last night's digest is neither sent nor given up (three failed attempts).
  function morningPending() {
    if (!on()) return false;
    // The summary of the shift carries the waiting approvals when it is due soon.
    if (shift.pending() || (shift.active() && shift.record().until - now() < 3 * 60 * MINUTE)) return true;
    if (shift.active()) return false;
    const w = nightNow();
    if (!w || !w.key) return false;
    if (w.inside) return true;
    const d = store.read().digest;
    return !(d?.key === w.key && (d.sent || (d.attempts || 0) >= DIGEST_ATTEMPTS));
  }
  // Track A (project card): a pure read for one project.
  function projectCard(project) {
    if (!visible(project)) return null;
    const v = view(project);
    return { goal: goalOf(project), counts: v.counts, next: v.next[0] || null, recent: store.activity(visible, { project, limit: 3 }) };
  }
  // planner: a heartbeat turn sees only accepted rows, never proposal or owner-item text.
  function summary({ planner = false } = {}) {
    const items = store.read().items.filter(x => visible(x.project) && (!planner || triageOf(x) === 'accepted'));
    const minimal = ({ id, project, title, status, depositImpact, impact, triage, guard, run, result, review }) => ({ id, project, title, status,
      ...(depositImpact !== undefined ? { depositImpact } : {}), ...(impact !== undefined ? { impact } : {}),
      ...(triage && triage !== 'accepted' ? { triage } : {}), ...(guard ? { guard } : {}),
      ...(run?.session ? { session: run.session } : {}), ...(status === 'running' && now() - run.at >= STALLED ? { stalled: true } : {}),
      ...(result ? { result: result.status, issues: result.issues, summary: result.answer?.slice(0, 240) } : {}), ...(review ? { review: review.status } : {}) });
    const waiting = (s.approvals || []).filter(a => a.status === 'pending' && a.generation === s.generation && visible(a.project)).slice(0, 6).map(a => ({ id: a.id, project: a.project }));
    const goals = goalsView();
    return { ...view(), backlog: items.slice().sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 8).map(minimal), waiting,
      goals: { default: goals.default, projects: Object.fromEntries(Object.entries(goals.projects).slice(0, 8)) },
      due: store.journal(visible, { due: true }).entries.slice(0, 5), recent: store.journal(visible).entries.slice(0, 3) };
  }
  // tickets: optional adapter { poll(): Promise<[{ id, project, title, body }]> } (spec section 10); not wired by default.
  let ticking = false;
  async function tick() {
    if (ticking || !on()) return;
    ticking = true;
    try {
      await shift.tick();
      if (!on() || now() < (store.read().nextAt || 0)) return;
      store.write(d => { d.nextAt = now() + HEARTBEAT; });
      store.prune();
      reconcile();
      // During a shift the owner sleeps: cards and alerts wait for its summary, work is started by the shift itself.
      if (shift.active()) return void await planMore();
      if (shift.pending()) return;
      const w = nightNow();
      // At night nothing pings the owner: cards and alerts wait for the morning digest, which goes first.
      if (w && !w.inside) {
        // A failing digest must not stall the rest of the heartbeat; it counts as an attempt and gives up after three.
        try { await morning(); } catch {
          store.write(d => { d.digest = { key: w.key, attempts: (d.digest?.key === w.key ? d.digest.attempts || 0 : 0) + 1, sent: false }; });
        }
      }
      const digested = () => { const d = store.read().digest; return !w || !w.key || (d?.key === w.key && (d.sent || (d.attempts || 0) >= DIGEST_ATTEMPTS)); };
      if (!w?.inside && digested()) await batch();
      if (!enabled()) return; // only the results of the shift are still being handed over
      await next(true);
      if (!on()) return;
      if (!w?.inside && digested()) await alertCritical();
      // Planning spends the leader's quota too: never under manual, and only inside the window in night mode.
      const planning = schedule() !== 'manual' && (!w || w.inside);
      if (planning) await planWork(projects(), PLAN_INTERVAL);
    } finally { ticking = false; }
  }
  // The planner may add one accepted local step per turn, as always. In a shift it is asked more often, but only when
  // there is less accepted work left than sessions to keep busy.
  async function planMore() {
    if (!shift.claiming() || store.candidates(visible).filter(x => shift.covers(x.project)).length >= shift.record().floor) return;
    if ((store.read().planAt || 0) > now() + SHIFT_PLAN_INTERVAL) store.write(d => { d.planAt = now(); });
    await planWork(projects().filter(shift.covers), SHIFT_PLAN_INTERVAL);
  }
  async function planWork(keys, interval) {
    if (!keys.length || !leaderIdle() || now() < (store.read().planAt || 0)) return;
    const planId = randomUUID();
    const due = store.journal(visible, { due: true }).entries.map(e => e.project).filter(key => keys.includes(key));
    const selected = store.write(d => {
      d.planAt = now() + interval;
      d.planId = planId;
      const start = (d.planCursor || 0) % keys.length;
      d.planCursor = (start + 2) % keys.length;
      return [...new Set([keys[start], keys[(start + 1) % keys.length], ...due])].slice(0, 6);
    });
    await plan(planId, selected);
  }
  // owner: a direct owner turn (not a heartbeat, worker notice or delivery); only it may accept a proposal.
  async function tool(action, args, route) {
    const target = args.session && roster().find(x => x.id === args.session);
    if (args.session) {
      const project = action === 'backlog_add' ? args.project : store.read().items.find(x => x.id === args.id)?.project;
      requireThat(target?.project === project && visible(project), 'Executor session is not available in this project.');
    }
    if (args.agent && !['backlog_list', 'journal', 'goal'].includes(action)) requireThat(agents().includes(args.agent), 'Executor is unavailable.');
    const owner = !route.heartbeat && route.direct === true;
    if (action === 'backlog_add') {
      if (route.heartbeat) requireThat(route.planProjects?.includes(args.project) && route.heartbeatId, 'Project is not assigned to this planning turn.');
      // A planner cannot launder a proposal (worker text) into a runnable item by re-adding it.
      if (route.heartbeat) requireThat(!store.resembles(args.project, `${args.title ?? ''} ${args.brief ?? ''}`, ['proposed', 'owner']), 'This matches a proposal or an owner item; only the owner can accept it.');
      if (route.wake) {
        // Added on a timer, without the owner: a proposal that waits for their yes.
        requireThat(args.triage === undefined || args.triage === 'proposed', 'A timer turn can only propose.');
        return store.add({ ...args, triage: undefined }, visible, null, { proposed: true });
      }
      requireThat(args.triage === undefined || args.triage === 'accepted', 'New items are accepted; use backlog_update to change triage.');
      return store.add(args, visible, route.heartbeatId);
    }
    if (action === 'backlog_update') return store.update(args, visible, { owner });
    if (action === 'backlog_list') return store.list(visible, route.heartbeat ? { ...args, triage: 'accepted' } : args);
    if (action === 'backlog_next') return next();
    if (action === 'decision') return store.decision(args, visible);
    if (action === 'goal') {
      if (args.type === undefined && args.metric === undefined && args.target === undefined && args.weight === undefined) {
        return args.project ? { project: args.project, goal: visible(args.project) || args.project === '*' ? goalOf(args.project) : null, presets: goalPresets } : { ...goalsView(), presets: goalPresets };
      }
      requireThat(owner, 'Goals are set in a direct owner turn.');
      const { project, ...input } = args;
      delete input.action;
      return setGoal(project || '*', input);
    }
    return store.journal(visible, args);
  }
  // Worktrees whose branch still waits for the owner's review: the review reads the folder.
  const workspaces = () => store.read().items.filter(x => x.status === 'ready' && !x.feed).map(x => x.result?.workspace).filter(Boolean);
  // The summary of a shift: one message with everything, the ready branches with their buttons on the same card.
  async function shiftSummary(x) {
    const key = `shift:${x.id}`;
    const existing = (s.approvals || []).findLast(a => a.kind === 'review_batch' && a.digest?.key === key);
    const done = async () => {
      const w = nightNow();
      store.write(d => { if (w && !w.inside && w.key) d.digest = { key: w.key, attempts: 1, sent: true }; d.digestSince = now(); });
      markAlerted([...alertRows(), ...shift.items().filter(i => i.status === 'blocked' && i.run)]); // they are in the summary
      if (x.pictures?.length) await host.pictures?.(x).catch(() => {});
      return true;
    };
    if (existing) return done(); // stored before a restart
    const generation = s.generation;
    for (const key of ['other', 'pictures']) x[key] = (x[key] || []).filter(o => visible(o.project)); // private since then
    const rows = openReview() ? [] : await readyRows();
    if (generation !== s.generation) return false;
    const items = shift.items().filter(i => visible(i.project));
    const stats = new Map(await Promise.all(items.filter(i => i.status === 'ready').map(async i => [i.id, await changes(i)])));
    const all = store.read().items.filter(i => visible(i.project));
    const data = shiftReport({ record: x, items, stats, offered: rows.map(i => i.id), after: shift.readings(), now: now(), tz: shift.tz(),
      owner: all.filter(i => triageOf(i) === 'owner' && i.status === 'todo'), proposals: all.filter(i => triageOf(i) === 'proposed' && i.status === 'todo').length,
      left: store.candidates(visible).filter(i => shift.covers(i.project)).length, waiting: pendingApprovals() });
    let section = null;
    try { section = morningSection?.open?.() || null; } catch { section = null; }
    const digest = { key, shift: data, ...(section?.id ? { section: section.id } : {}) };
    if (section?.id) data.waiting = 0;
    let ok = false;
    try {
      if (rows.length) {
        const card = await requestBatch(rows.map(manifestItem), { digest });
        ok = Boolean(card?.id);
        if (ok && section?.id) { try { await morningSection.bind?.(section.id, { recordId: card.id }); } catch {} }
      } else ok = Boolean(await sendDigest?.(digest));
    } catch { ok = false; }
    if (!ok) { if (section?.id) { try { morningSection.drop?.(section.id); } catch {} } return false; }
    store.note({ kind: 'digest', project: null, text: `Night shift: ${data.counts.done} done, ${data.counts.ready} ready, ${data.counts.problems} not finished`, why: `${x.starts} start(s)` });
    return done();
  }
  const shift = createNightShift({ s, now, save, dir: host.dir, store, visible, policy: night, load: host.load, stopRun: host.stopRun, heavyFull: host.heavyFull, grant: host.grant,
    hold: host.hold, cpu: host.cpu, disk: diskLow, launch: options => next(true, options), report: shiftSummary });
  const titleOf = id => store.read().items.find(x => x.id === id)?.title || '';
  return { store, titleOf, on, enabled, shift, shiftView, dropped, heavyRuns, isHeavyRun, wokeRun: runId => store.woke(runId), toggle, workspaces, cleanup, restoreCleanup: () => store.restore(), complete, tick, tool, summary, reviewBatch, intakeReport, setSchedule, setGoal, goals: goalsView, view, projectCard, morningPending,
    schedule, night, log: opts => store.activity(visible, opts), list: opts => store.list(visible, opts),
    find: prefix => store.read().items.filter(x => visible(x.project) && typeof prefix === 'string' && prefix.length >= 4 && x.id.startsWith(prefix)),
    accept: id => store.update({ id, triage: 'accepted' }, visible, { owner: true }), dismiss: id => store.dismiss(id, visible),
    // What waits for the owner's word: his own items first, then proposals, newest first; the list is cleaned before it is shown.
    proposals() {
      store.tidy();
      const order = x => (triageOf(x) === 'owner' ? 0 : x.about === 'decision' ? 1 : 2);
      return structuredClone(store.read().items.filter(x => visible(x.project) && x.status === 'todo' && ['owner', 'proposed'].includes(triageOf(x)))
        .sort((a, b) => order(a) - order(b) || b.createdAt - a.createdAt));
    },
    configIssues: () => config()?.issues || [] };
}
