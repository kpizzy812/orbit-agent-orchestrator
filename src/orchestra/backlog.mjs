import { randomUUID } from 'node:crypto';
import { guardCategory } from './autonomy-guard.mjs';
import { impactOf } from './goals.mjs';
import { DUPLICATE_AT, fingerprint, similarity } from './intake.mjs';

const MAX_ITEMS = 500;
const MAX_LINKS = 12;
const MAX_LIST = 20;
const MAX_DECISIONS = 500;
const statuses = ['todo', 'running', 'ready', 'done', 'blocked', 'cancelled'];
export const triages = ['accepted', 'proposed', 'owner'];
const efforts = ['S', 'M', 'L'];
const OPEN = ['todo', 'running', 'ready', 'blocked'];
const MAX_ACTIVITY = 200;
const MAX_IGNORED = 200;
const IGNORE_FOR = 30 * 86_400_000;
const PROPOSAL_TTL = 14 * 86_400_000;
const DAY = 86_400_000;
// Items saved before triage existed are leader-added and runnable.
export const triageOf = item => item.triage || 'accepted';
const check = (condition, message) => { if (!condition) throw Object.assign(new Error(message), { status: 400 }); };
const text = (value, limit, name) => {
  check(typeof value === 'string' && value.trim() && value.length <= limit, `Expected ${name} (up to ${limit} characters).`);
  return value.trim().replace(/(?:Bearer\s+|(?:token|secret|password|api[_-]?key)\s*[:=]\s*)[^\s]+/gi, '[hidden]');
};
const number = (value, name) => {
  check(typeof value === 'number' && Number.isFinite(value), `Expected a finite number for ${name}.`);
  return value;
};
const activityText = value => String(value ?? '').replace(/[\p{Cc}\p{Cf}]+/gu, ' ').replace(/(?:Bearer\s+|(?:token|secret|password|api[_-]?key)\s*[:=]\s*)[^\s]+/gi, '[hidden]').replace(/\s+/gu, ' ').trim();

// Owns only the autonomy subtree of the worker's persistent state. Mutations are synchronous so two
// tool calls/ticks cannot claim the same row while one waits for the queue or Telegram.
// scoreOf(item) ranks runnable items (goal-aware, see goals.mjs); the default keeps the legacy deposit order.
export function createBacklog(s, { save, now = Date.now, scoreOf = impactOf }) {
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
    const category = item.allowed ? null : guardCategory(`${item.title}\n${item.brief}`);
    if (category) {
      check(intake, `Backlog work must stay local (${category}). Request sensitive actions separately through owner approval.`);
      item.triage = 'owner';
      item.guard = category;
    } else delete item.guard;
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
  function add(args, visible, planningId) {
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
      item.fingerprint = fingerprint(`${item.title} ${item.brief}`);
      d.items.push(item);
      note(d, { kind: 'added', project: item.project, itemId: item.id, text: item.title, why: planningId ? 'Planner heartbeat' : 'Orchestrator' });
      return item;
    });
  }
  function update(args, visible) {
    return write(d => {
      const item = get(d, args.id, visible);
      check(!['running', 'ready', 'done'].includes(item.status), 'An item in progress, ready for review, or completed cannot be edited.');
      fields(d, item, args, visible);
      if (args.status !== undefined) {
        check(['todo', 'blocked', 'cancelled'].includes(args.status), 'This status is managed by the orchestration engine.');
        item.status = args.status;
        delete item.review;
        delete item.run;
        delete item.result;
      }
      item.updatedAt = now();
      return item;
    });
  }
  function list(visible, { project, status, page = 1 } = {}) {
    check(Number.isSafeInteger(page) && page > 0 && (!status || statuses.includes(status)), 'Invalid backlog filter.');
    const items = read().items.filter(x => visible(x.project) && (!project || x.project === project) && (!status || x.status === status)).sort(rank);
    return structuredClone({ total: items.length, items: items.slice((page - 1) * MAX_LIST, page * MAX_LIST) });
  }
  const eligible = (d, item) => item.status === 'todo' && item.dependsOn.every(id => d.items.some(x => x.id === id && x.status === 'done'));
  const candidates = visible => structuredClone(read().items.filter(x => visible(x.project) && eligible(read(), x)).sort(rank));
  function claim(id, visible, generation, automatic = false) {
    return write(d => {
      const item = get(d, id, visible);
      check(eligible(d, item) && !d.items.some(x => x.project === item.project && x.status === 'running'), 'Backlog item is not available.');
      item.status = 'running';
      item.run = { id: randomUUID(), generation, at: now() };
      item.updatedAt = now();
      if (automatic && d.decisions.length < MAX_DECISIONS && !d.decisions.some(x => x.itemId === id && x.source === 'heartbeat')) {
        d.decisions.push({ id: randomUUID(), itemId: id, project: item.project, source: 'heartbeat', at: item.updatedAt,
          decision: `Select backlog objective: ${item.title}`, why: 'Highest-priority eligible objective with a free project and executor.',
          metric: 'Additional deposits vs baseline (7 days after selection)', expected: item.depositImpact, checkAt: item.updatedAt + 7 * 86_400_000 });
      }
      return item;
    });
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
    const entries = read().decisions.filter(x => visible(x.project) && (!project || x.project === project) && (!due || x.actual === undefined && x.checkAt <= now())).reverse();
    return structuredClone({ total: entries.length, entries: entries.slice((page - 1) * MAX_LIST, page * MAX_LIST) });
  }
  return { add, update, list, candidates, claim, progress, review, decision, journal, read, write };
}
