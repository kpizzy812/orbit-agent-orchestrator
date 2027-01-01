import { randomUUID } from 'node:crypto';
import { guardCategory } from './autonomy-guard.mjs';
import { impactOf } from './goals.mjs';
import { cutText, fingerprint, isStatement, plainLine, sameMatter } from './intake.mjs';
import { redact } from '../redact.mjs';
import { backlogOutcomes } from '../bot/usage-outcome.mjs';

const MAX_ITEMS = 500;
const MAX_LINKS = 12;
const MAX_LIST = 20;
const MAX_DECISIONS = 500;
const statuses = ['todo', 'running', 'ready', 'done', 'blocked', 'cancelled'];
export const triages = ['accepted', 'proposed', 'owner'];
const efforts = ['S', 'M', 'L'];
const OPEN = ['todo', 'running', 'ready', 'blocked'];
const MAX_ACTIVITY = 200;
const IGNORE_FOR = 30 * 86_400_000;
const PROPOSAL_TTL = 7 * 86_400_000;
const DAY = 86_400_000;
// Items saved before triage existed are leader-added and runnable.
export const triageOf = item => item.triage || 'accepted';
const check = (condition, message) => { if (!condition) throw Object.assign(new Error(message), { status: 400 }); };
const text = (value, limit, name) => {
  check(typeof value === 'string' && value.trim() && value.length <= limit, `Expected ${name} (up to ${limit} characters).`);
  return redact(value.trim());
};
const number = (value, name) => {
  check(typeof value === 'number' && Number.isFinite(value), `Expected a finite number for ${name}.`);
  return value;
};
const activityText = value => redact(String(value ?? '').replace(/[\p{Cc}\p{Cf}]+/gu, ' ')).replace(/\s+/gu, ' ').trim();

// Owns only the autonomy subtree of the worker's persistent state. Mutations are synchronous so two
// tool calls/ticks cannot claim the same row while one waits for the queue or Telegram.
// scoreOf(item) ranks runnable items (goal-aware, see goals.mjs); the default keeps the legacy deposit order.
// onOutcomes([{ run, outcome }]): a decision about a finished run (accepted, rework, discarded), for the usage journal.
export function createBacklog(s, { save, now = Date.now, scoreOf = impactOf, onOutcomes = null }) {
  const read = () => s.autonomy || { items: [], decisions: [] };
  const rank = (a, b) => scoreOf(b) - scoreOf(a) || a.createdAt - b.createdAt || a.id.localeCompare(b.id);
  // "What ORBIT did itself and why": a bounded, redacted ring that the owner reads with /orchestrator autonomy log.
  function note(d, entry) {
    const row = { at: now(), kind: entry.kind, project: entry.project ?? null, text: activityText(entry.text).slice(0, 200),
      ...(entry.itemId ? { itemId: entry.itemId } : {}), ...(entry.why ? { why: activityText(entry.why).slice(0, 300) } : {}) };
    d.activity = [...(d.activity || []), row].slice(-MAX_ACTIVITY);
    return row;
  }
  function write(change) {
    const draft = structuredClone(read());
    const result = change(draft);
    const previous = s.autonomy;
    s.autonomy = draft;
    try { save(); } catch (error) {
      if (previous) s.autonomy = previous;
      else delete s.autonomy;
      throw error;
    }
    if (onOutcomes) {
      try { const marks = backlogOutcomes(previous?.items, draft.items); if (marks.length) onOutcomes(marks); }
      catch (error) { console.error('Usage outcome:', error.message); }
    }
    return structuredClone(result);
  }
  const get = (d, id, visible) => {
    const item = d.items.find(x => x.id === id && visible(x.project));
    check(item, 'Backlog item not found.');
    return item;
  };
  // intake=true: a guarded text becomes an owner-only item instead of an error (signals are not instructions).
  function fields(d, item, args, visible, { intake = false } = {}) {
    if (args.title !== undefined) item.title = text(args.title, 160, 'title');
    if (args.brief !== undefined) item.brief = text(args.brief, 3000, 'brief');
    // Text is (re)classified only when it is written, so an owner item can still be cancelled or re-estimated.
    if (args.title !== undefined || args.brief !== undefined) {
      const category = guardCategory(`${item.title}\n${item.brief}`);
      if (category) {
        check(intake, `Backlog work must stay local (${category}). Request sensitive actions separately through owner approval.`);
        item.triage = 'owner';
        item.guard = category;
      } else if (item.guard) {
        // Rewritten text no longer needs the owner, but it is still not runnable until the owner accepts it.
        delete item.guard;
        item.triage = 'proposed';
      }
    }
    if (args.depositImpact !== undefined) {
      item.depositImpact = number(args.depositImpact, 'depositImpact');
      check(item.depositImpact >= 0, 'Expected non-negative depositImpact.');
    }
    if (args.impact !== undefined) {
      item.impact = number(args.impact, 'impact');
      check(item.impact >= 0 && item.impact <= 1e12, 'Expected a non-negative impact in goal units.');
    }
    if (args.confidence !== undefined) {
      check(typeof args.confidence === 'number' && args.confidence >= 0.1 && args.confidence <= 1, 'Expected confidence from 0.1 to 1.');
      item.confidence = args.confidence;
    }
    if (args.effort !== undefined) {
      check(efforts.includes(args.effort), 'Expected effort S, M or L.');
      item.effort = args.effort;
    }
    if (args.session !== undefined) item.session = args.session === null ? null : text(args.session, 200, 'session');
    if (args.agent !== undefined) item.agent = args.agent === null ? null : text(args.agent, 80, 'agent');
    if (args.dependsOn !== undefined) {
      check(Array.isArray(args.dependsOn) && args.dependsOn.length <= MAX_LINKS, 'Invalid dependencies.');
      item.dependsOn = [...new Set(args.dependsOn)];
      for (const id of item.dependsOn) {
        const dep = get(d, id, visible);
        // Keep dependency IDs inside the same privacy contour even if project policy changes later.
        check(dep.project === item.project, 'Dependencies must belong to the same project.');
      }
      const seen = new Set();
      function visit(id) {
        check(id !== item.id, 'Circular dependency.');
        if (seen.has(id)) return;
        seen.add(id);
        for (const next of get(d, id, visible).dependsOn) visit(next);
      }
      item.dependsOn.forEach(visit);
    }
  }
  function add(args, visible, planningId, { proposed = false } = {}) {
    check(visible(args.project), 'Project not available to the orchestrator.');
    check(args.title !== undefined && args.brief !== undefined && (args.impact !== undefined || args.depositImpact !== undefined), 'Title, brief and impact are required.');
    return write(d => {
      check(d.items.length < MAX_ITEMS, 'Backlog is full.');
      if (planningId) {
        check(d.planId === planningId && d.lastPlanAdded !== planningId, 'This heartbeat can add at most one item.');
        d.lastPlanAdded = planningId;
      }
      const item = { id: randomUUID(), project: args.project, status: 'todo', triage: 'accepted', dependsOn: [], session: null, agent: null,
        source: { kind: planningId ? 'planner' : 'manual', at: now() }, createdAt: now(), updatedAt: now() };
      fields(d, item, args, visible);
      if (proposed) {
        check(d.items.filter(x => triageOf(x) === 'proposed' && x.status === 'todo').length < 30, 'Too many proposals are waiting for the owner.');
        if (item.triage === 'accepted') item.triage = 'proposed';
      }
      // An unattended planner cannot claim certainty: its confidence is capped.
      if (planningId) item.confidence = Math.min(item.confidence ?? 0.5, 0.7);
      item.fingerprint = fingerprint(`${item.title} ${item.brief}`);
      d.items.push(item);
      note(d, { kind: 'added', project: item.project, itemId: item.id, text: item.title, why: planningId ? 'Planner heartbeat' : 'Orchestrator' });
      return item;
    });
  }
  // owner=true only for a direct owner turn or an owner command: the only way a proposal becomes runnable.
  function update(args, visible, { owner = false } = {}) {
    return write(d => {
      const item = get(d, args.id, visible);
      check(!['running', 'ready', 'done'].includes(item.status), 'An item in progress, ready for review, or completed cannot be edited.');
      fields(d, item, args, visible);
      if (args.triage !== undefined) {
        check(triages.includes(args.triage), 'Expected triage accepted, proposed or owner.');
        check(args.triage !== 'accepted' || triageOf(item) !== 'owner', 'This item needs the owner to act; it cannot be made runnable.');
        check(args.triage !== 'accepted' || triageOf(item) === 'accepted' || owner, 'Only the owner can accept a proposal.');
        if (args.triage !== triageOf(item)) note(d, { kind: args.triage === 'accepted' ? 'accepted' : 'triage', project: item.project, itemId: item.id, text: item.title, why: `Triage: ${args.triage}` });
        item.triage = args.triage;
      }
      if (args.status !== undefined) {
        check(['todo', 'blocked', 'cancelled'].includes(args.status), 'This status is managed by the orchestration engine.');
        item.status = args.status;
        delete item.review;
        delete item.run;
        delete item.result;
        delete item.skip;
      }
      item.fingerprint = fingerprint(`${item.title} ${item.brief}`);
      item.updatedAt = now();
      return item;
    });
  }
  function list(visible, { project, status, triage, page = 1 } = {}) {
    check(Number.isSafeInteger(page) && page > 0 && (!status || statuses.includes(status)) && (!triage || triages.includes(triage)), 'Invalid backlog filter.');
    const items = read().items.filter(x => visible(x.project) && (!project || x.project === project) && (!status || x.status === status) && (!triage || triageOf(x) === triage)).sort(rank);
    return structuredClone({ total: items.length, items: items.slice((page - 1) * MAX_LIST, page * MAX_LIST) });
  }
  const eligible = (d, item) => item.status === 'todo' && triageOf(item) === 'accepted' && item.dependsOn.every(id => d.items.some(x => x.id === id && x.status === 'done'));
  const candidates = visible => structuredClone(read().items.filter(x => visible(x.project) && eligible(read(), x)).sort(rank));
  // forecast: { metric, horizonDays, why } from the project goal; the decision journal keeps the reason for the pick.
  // shift: { id, heavy } of the night shift, where several runs of one project go on side by side in their own worktrees.
  function claim(id, visible, generation, automatic = false, forecast = null, shift = null) {
    return write(d => {
      const item = get(d, id, visible);
      check(eligible(d, item) && (shift || !d.items.some(x => x.project === item.project && x.status === 'running')), 'Backlog item is not available.');
      item.status = 'running';
      item.run = { id: randomUUID(), generation, at: now(), ...(automatic ? { automatic: true } : {}), ...(shift?.heavy ? { heavy: true } : {}) };
      if (shift && item.shift !== shift.id) { item.shift = shift.id; delete item.restarts; delete item.startFails; }
      item.updatedAt = now();
      delete item.skip;
      const why = forecast?.why || 'Highest-priority eligible objective with a free project and executor.';
      if (automatic && d.decisions.length < MAX_DECISIONS && !d.decisions.some(x => x.itemId === id && x.source === 'heartbeat')) {
        const days = forecast?.horizonDays || 7;
        d.decisions.push({ id: randomUUID(), itemId: id, project: item.project, source: 'heartbeat', at: item.updatedAt,
          decision: `Select backlog objective: ${item.title}`, why: activityText(why).slice(0, 800),
          metric: activityText(`${forecast?.metric || 'Additional deposits'} vs baseline (${days} days after selection)`).slice(0, 120),
          expected: impactOf(item), checkAt: item.updatedAt + days * DAY });
      }
      note(d, { kind: 'selected', project: item.project, itemId: item.id, text: item.title, why: automatic ? why : 'Started by the orchestrator (backlog_next).' });
      return item;
    });
  }
  // A heavy run that slept until a limit reset takes its slot again from now.
  function woke(runId) {
    write(d => { const row = d.items.find(x => x.run?.id === runId); if (row) row.run.wokeAt = now(); });
  }
  // Records a skip reason once per item and reason, so a two-minute heartbeat does not flood the activity log.
  function skip(id, reason) {
    const item = read().items.find(x => x.id === id);
    if (!item || item.skip === reason) return;
    write(d => {
      const row = d.items.find(x => x.id === id);
      row.skip = reason;
      note(d, { kind: 'skipped', project: row.project, itemId: row.id, text: row.title, why: reason });
    });
  }
  // A claim-time guard hit: the text needs the owner, never a background run.
  function guard(id, category) {
    return write(d => {
      const row = d.items.find(x => x.id === id);
      if (!row) return null;
      Object.assign(row, { triage: 'owner', guard: category, updatedAt: now() });
      note(d, { kind: 'guarded', project: row.project, itemId: row.id, text: row.title, why: `Needs the owner: ${category}` });
      return row;
    });
  }
  // Same-item retry after the critic rejected the evidence (mismatch/unverified), at most once. Ambiguous
  // infrastructure states (missing run, unconfirmed dispatch) are never retried automatically.
  function retry(id, runId, issues) {
    return write(d => {
      const row = d.items.find(x => x.id === id && x.run?.id === runId && x.status === 'blocked');
      if (!row || (row.retries || 0) >= 1 || triageOf(row) !== 'accepted') return null;
      row.retries = (row.retries || 0) + 1;
      row.retryNote = activityText((issues || []).join('; ')).slice(0, 600) || 'The previous result could not be verified.';
      row.status = 'todo';
      row.previousRun = { id: row.run.id, result: row.result?.status };
      delete row.run;
      delete row.result;
      row.updatedAt = now();
      note(d, { kind: 'retry', project: row.project, itemId: row.id, text: row.title, why: `Evidence check failed: ${row.retryNote}` });
      return row;
    });
  }
  // Back to the queue without a result: a silent or lost session once per shift, a task that never started twice.
  function requeue(id, runId, { reason, note: why = '' }) {
    return write(d => {
      const row = d.items.find(x => x.id === id && x.run?.id === runId && x.status === 'running');
      const field = reason === 'start' ? 'startFails' : 'restarts';
      if (!row || triageOf(row) !== 'accepted' || (row[field] || 0) >= (reason === 'start' ? 2 : 1)) return null;
      row[field] = (row[field] || 0) + 1;
      row.status = 'todo';
      if (reason !== 'start') { row.retryNote = activityText(why).slice(0, 600); row.previousRun = { id: runId, result: reason }; }
      delete row.run;
      delete row.result;
      row.updatedAt = now();
      note(d, { kind: 'retry', project: row.project, itemId: row.id, text: row.title, why: why || 'The task could not start.' });
      return row;
    });
  }
  // Automatic intake. signal: { kind: 'report' | 'ticket', project, title, brief, ref }. Never runnable by itself:
  // a new row is a proposal (or an owner item if the text is guarded); duplicates only raise `seen`.
  function ingest(signal, visible, { perProjectDaily = 5, maxProposed = 30 } = {}) {
    if (!visible(signal.project)) return { status: 'hidden' };
    const title = cutText(plainLine(signal.title), 160);
    if (title.length < 6 || (signal.kind === 'report' && !isStatement(title))) return { status: 'empty' };
    const brief = cutText(activityText(signal.brief || signal.title), 3000);
    const fp = fingerprint(title);
    return write(d => {
      const mine = d.items.filter(x => x.project === signal.project && sameMatter(fingerprint(x.title), fp));
      // The owner has said no: the same thing is not offered again for a month.
      if (mine.some(x => x.dismissedAt && now() - x.dismissedAt < IGNORE_FOR)) return { status: 'dismissed' };
      const dup = mine.find(x => OPEN.includes(x.status));
      if (dup) {
        if (signal.recommend && !dup.recommend) dup.recommend = activityText(signal.recommend).slice(0, 240);
        dup.seen = (dup.seen || 1) + 1;
        dup.lastSeenAt = now();
        if (dup.seen <= 6) note(d, { kind: 'duplicate', project: dup.project, itemId: dup.id, text: dup.title, why: `Reported again (${dup.seen}x) from ${signal.kind}` });
        return { status: 'duplicate', id: dup.id, seen: dup.seen };
      }
      const today = Math.floor(now() / DAY);
      const fresh = d.items.filter(x => x.project === signal.project && ['report', 'ticket'].includes(x.source?.kind) && Math.floor(x.createdAt / DAY) === today).length;
      const proposed = d.items.filter(x => (triageOf(x) === 'proposed' || signal.question && triageOf(x) === 'owner') && x.status === 'todo').length;
      if (fresh >= perProjectDaily || proposed >= maxProposed || d.items.length >= MAX_ITEMS) {
        d.intakeDropped = (d.intakeDropped || 0) + 1;
        return { status: 'capped' };
      }
      const item = { id: randomUUID(), project: signal.project, status: 'todo', triage: 'proposed', dependsOn: [], session: null, agent: null,
        source: { kind: signal.kind, ...(signal.ref ? { ref: String(signal.ref).slice(0, 80) } : {}), at: now() },
        ...(signal.about ? { about: signal.about } : {}), ...(signal.recommend ? { recommend: activityText(signal.recommend).slice(0, 240) } : {}),
        impact: 0, seen: 1, createdAt: now(), updatedAt: now() };
      fields(d, item, { title, brief }, visible, { intake: true });
      if (signal.question) Object.assign(item, { triage: 'owner', question: true }); // for the owner to answer, there is nothing to run
      item.fingerprint = fingerprint(`${title} ${brief}`);
      d.items.push(item);
      note(d, { kind: 'intake', project: item.project, itemId: item.id, text: item.title, why: item.guard ? `From ${signal.kind}; needs the owner: ${item.guard}` : `Proposed from ${signal.kind}` });
      return { status: item.triage, id: item.id };
    });
  }
  // Housekeeping: proposals expire, finished rows and stale auto-forecasts are pruned so intake never fills the store.
  function prune() {
    tidy();
    const at = now();
    const d0 = read();
    // A question taken from a report goes the same way: after a week it has been answered elsewhere.
    const unanswered = x => (triageOf(x) === 'proposed' || x.question) && x.status === 'todo' && at - (x.restoredAt || x.createdAt) > PROPOSAL_TTL;
    const stale = x => unanswered(x) ||
      (['done', 'cancelled'].includes(x.status) && at - x.updatedAt > 30 * DAY);
    const oldForecast = x => x.source === 'heartbeat' && x.actual === undefined && !x.expired && at - x.checkAt > 14 * DAY;
    if (!d0.items.some(stale) && !(d0.decisions || []).some(oldForecast)) return;
    write(d => {
      for (const x of d.items) if (unanswered(x)) {
        x.status = 'cancelled';
        x.updatedAt = at;
        note(d, { kind: 'expired', project: x.project, itemId: x.id, text: x.title, why: x.question ? 'No answer within 7 days.' : 'Proposal was not accepted within 7 days.' });
      }
      const keep = new Set(d.items.filter(x => !(['done', 'cancelled'].includes(x.status) && at - x.updatedAt > 30 * DAY)).map(x => x.id));
      // Keep rows that an open dependency still points to.
      for (const x of d.items) if (keep.has(x.id)) for (const dep of x.dependsOn || []) keep.add(dep);
      d.items = d.items.filter(x => keep.has(x.id));
      for (const x of d.decisions || []) if (oldForecast(x)) x.expired = true;
    });
  }
  function resembles(project, value, kinds) {
    const fp = fingerprint(value);
    return read().items.some(x => x.project === project && x.status === 'todo' && kinds.includes(triageOf(x)) &&
      sameMatter(x.fingerprint || fingerprint(`${x.title} ${x.brief}`), fp));
  }
  // Report proposals saved by older versions: fragments of headings go, cut titles are restored from the stored text,
  // repeats become one row. Runs at every prune and changes nothing once the list is clean.
  function tidy() {
    const plan = { drop: new Map(), title: new Map(), seen: new Map() }, kept = [];
    for (const x of read().items) {
      if (x.source?.kind !== 'report' || x.status !== 'todo' || triageOf(x) === 'accepted') continue;
      const full = plainLine(String(x.brief || '').replace(/^(?:next|not_done|decision|blocked): /u, ''));
      const cut = full.length > x.title.length && full.startsWith(plainLine(x.title).replace(/…$/u, ''));
      let title = cutText(cut ? full : plainLine(x.title), 160);
      if (!isStatement(title)) { plan.drop.set(x.id, 'Not a complete proposal.'); continue; }
      title = title[0].toUpperCase() + title.slice(1);
      const fp = fingerprint(title), twin = kept.find(k => k.project === x.project && sameMatter(k.fp, fp));
      if (twin) { plan.drop.set(x.id, `Same as ${twin.id.slice(0, 8)}.`); plan.seen.set(twin.id, (plan.seen.get(twin.id) || 0) + (x.seen || 1)); continue; }
      kept.push({ id: x.id, project: x.project, fp });
      if (title !== x.title) plan.title.set(x.id, title);
    }
    if (!plan.drop.size && !plan.title.size) return 0;
    write(d => {
      for (const x of d.items) {
        if (plan.title.has(x.id)) x.title = plan.title.get(x.id);
        if (plan.seen.has(x.id)) x.seen = (x.seen || 1) + plan.seen.get(x.id);
        if (!plan.drop.has(x.id)) continue;
        x.status = 'cancelled';
        x.updatedAt = now();
        note(d, { kind: 'expired', project: x.project, itemId: x.id, text: x.title, why: plan.drop.get(x.id) });
      }
    });
    return plan.drop.size;
  }
  // Open proposals that were collected from reports by themselves. Accepted rows and questions for the owner are not among them.
  const collected = x => x.source?.kind === 'report' && x.status === 'todo' && triageOf(x) === 'proposed';
  const leftovers = () => structuredClone(read().items.filter(collected));
  // Cancels exactly the listed rows under one id; restore() brings that set back.
  function retire(ids, retireId) {
    return write(d => {
      const rows = d.items.filter(x => ids.includes(x.id) && collected(x));
      for (const x of rows) Object.assign(x, { status: 'cancelled', retired: retireId, updatedAt: now() });
      if (rows.length) { d.retired = retireId; note(d, { kind: 'expired', project: null, text: `Proposals collected from reports: ${rows.length} cancelled`, why: `Owner command, ${retireId}` }); }
      return rows.length;
    });
  }
  function restore() {
    return write(d => {
      const rows = d.retired ? d.items.filter(x => x.retired === d.retired && x.status === 'cancelled') : [];
      for (const x of rows) { Object.assign(x, { status: 'todo', restoredAt: now(), updatedAt: now() }); delete x.retired; }
      if (rows.length) note(d, { kind: 'intake', project: null, text: `Proposals collected from reports: ${rows.length} restored`, why: `Owner command, ${d.retired}` });
      delete d.retired;
      return rows.length;
    });
  }
  // The owner's "no" to a proposal; the row is kept so that ingest() does not offer the same thing again.
  function dismiss(id, visible) {
    return write(d => {
      const item = get(d, id, visible);
      check(['todo', 'blocked'].includes(item.status), 'This item is no longer open.');
      Object.assign(item, { status: 'cancelled', dismissedAt: now(), updatedAt: now() });
      note(d, { kind: 'rejected', project: item.project, itemId: item.id, text: item.title, why: 'Dismissed by the owner.' });
      return item;
    });
  }
  function activity(visible, { project, limit = 15 } = {}) {
    // Installation-level entries (schedule, default goal, digest) have no project and are always shown.
    return structuredClone((read().activity || []).filter(x => (x.project == null ? !project : visible(x.project) && (!project || x.project === project))).slice(-limit).reverse());
  }
  function progress(id, runId, status, fields = {}) {
    const old = read().items.find(x => x.id === id && x.run?.id === runId && x.status === 'running');
    if (!old) return null;
    return write(d => Object.assign(d.items.find(x => x.id === id), fields, { status, updatedAt: now() }));
  }
  function review(id, runId, value) {
    return write(d => {
      const item = d.items.find(x => x.id === id && x.run?.id === runId && x.status === 'ready');
      check(item, 'Backlog result has changed.');
      Object.assign(item, value, { updatedAt: now() });
      return item;
    });
  }
  function decision(args, visible) {
    return write(d => {
      if (args.id !== undefined) {
        const entry = d.decisions.find(x => x.id === args.id && visible(x.project));
        check(entry && entry.actual === undefined, 'Open decision not found.');
        const actual = number(args.actual, 'actual');
        const delta = number(actual - entry.expected, 'actual minus expected');
        Object.assign(entry, { actual, delta, evidence: text(args.evidence, 800, 'evidence'), lesson: text(args.lesson, 500, 'lesson'), reviewedAt: now() });
        return entry;
      }
      check(visible(args.project), 'Project not available to the orchestrator.');
      const at = now();
      check(Number.isSafeInteger(args.checkAt) && args.checkAt > at, 'checkAt must be a future Unix timestamp in milliseconds.');
      check(d.decisions.length < MAX_DECISIONS, 'Decision journal is full.');
      const entry = { id: randomUUID(), project: args.project, at, checkAt: args.checkAt, decision: text(args.decision, 500, 'decision'),
        why: text(args.why, 800, 'why'), metric: text(args.metric, 120, 'metric'), expected: number(args.expected, 'expected') };
      if (args.itemId !== undefined) {
        check(get(d, args.itemId, visible).project === args.project, 'The backlog item belongs to a different project.');
        entry.itemId = args.itemId;
      }
      d.decisions.push(entry);
      return entry;
    });
  }
  function journal(visible, { project, due = false, page = 1 } = {}) {
    check(Number.isSafeInteger(page) && page > 0, 'Invalid journal page.');
    const entries = read().decisions.filter(x => visible(x.project) && (!project || x.project === project) && (!due || x.actual === undefined && !x.expired && x.checkAt <= now())).reverse();
    return structuredClone({ total: entries.length, entries: entries.slice((page - 1) * MAX_LIST, page * MAX_LIST) });
  }
  return { add, update, list, candidates, claim, woke, skip, guard, retry, requeue, ingest, prune, tidy, leftovers, retire, restore, dismiss, activity, resembles, note: entry => write(d => note(d, entry)), progress, review, decision, journal, read, write };
}
