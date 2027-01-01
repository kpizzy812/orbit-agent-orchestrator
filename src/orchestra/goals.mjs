// Project goals for autonomy: an arbitrary metric with a type, set per project or as an installation default.
// The backlog ranks items by expected impact on the project's goal (a unit-free fraction of the goal target),
// so a revenue project and a stability project compete only through the owner's weights. No project names here.
import { readFileSync } from 'node:fs';
import { join, relative, resolve, isAbsolute } from 'node:path';
import { normalizeNight, sameTime, validTime, validZone } from './night.mjs';

export const GOAL_TYPES = Object.freeze(['growth', 'revenue', 'deposits', 'stability', 'velocity', 'content', 'custom']);
export const EFFORT_COST = Object.freeze({ S: 1, M: 2, L: 4 });
const DEFAULT_KEY = '*';
const MAX_FILE = 64 * 1024;

// One-line setup for a new installation: a type gives a sensible metric, direction, target and horizon.
export const goalPresets = Object.freeze({
  growth: { metric: 'new active users per week', direction: 'up', target: 20, horizonDays: 7 },
  revenue: { metric: 'additional revenue', unit: 'USD', direction: 'up', target: 100, horizonDays: 30 },
  deposits: { metric: 'additional deposits', direction: 'up', target: 5, horizonDays: 7 },
  stability: { metric: 'failed runs or incidents per week', direction: 'down', target: 1, horizonDays: 7 },
  velocity: { metric: 'accepted changes per week', direction: 'up', target: 3, horizonDays: 7 },
  content: { metric: 'published pieces per week', direction: 'up', target: 2, horizonDays: 7 },
  custom: { metric: 'expected value (relative)', direction: 'up', target: 1, horizonDays: 7 },
});
export const FALLBACK_GOAL = Object.freeze({ type: 'custom', ...goalPresets.custom, weight: 1, source: 'preset' });

const bad = message => Object.assign(new Error(message), { status: 400 });
const line = (value, limit) => typeof value === 'string' && value.trim() && value.length <= limit && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value);
const finite = value => typeof value === 'number' && Number.isFinite(value);

// Validates one goal and fills the preset for its type. strict=false drops invalid fields (installation file);
// strict=true throws on the first invalid field (owner/leader input).
export function normalizeGoal(input, { strict = true, source = 'owner', now = Date.now } = {}) {
  const issues = [];
  const fail = message => { if (strict) throw bad(message); issues.push(message); };
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    if (strict) throw bad('Expected a goal object.');
    return { goal: null, issues: ['Expected a goal object.'] };
  }
  const type = GOAL_TYPES.includes(input.type) ? input.type : (input.type === undefined ? 'custom' : (fail(`Goal type must be one of: ${GOAL_TYPES.join(', ')}.`), 'custom'));
  const goal = { type, ...goalPresets[type], weight: 1 };
  if (input.metric !== undefined) line(input.metric, 80) ? goal.metric = input.metric.trim() : fail('Goal metric must be one line of up to 80 characters.');
  if (input.unit !== undefined) line(input.unit, 20) ? goal.unit = input.unit.trim() : fail('Goal unit must be up to 20 characters.');
  if (input.direction !== undefined) ['up', 'down'].includes(input.direction) ? goal.direction = input.direction : fail('Goal direction must be up or down.');
  if (input.target !== undefined) finite(input.target) && input.target > 0 && input.target <= 1e12 ? goal.target = input.target : fail('Goal target must be a positive number.');
  if (input.horizonDays !== undefined) Number.isInteger(input.horizonDays) && input.horizonDays >= 1 && input.horizonDays <= 90 ? goal.horizonDays = input.horizonDays : fail('Goal horizonDays must be an integer from 1 to 90.');
  if (input.weight !== undefined) finite(input.weight) && input.weight >= 0 && input.weight <= 10 ? goal.weight = input.weight : fail('Goal weight must be from 0 to 10.');
  if (input.baseline !== undefined) finite(input.baseline) ? goal.baseline = input.baseline : fail('Goal baseline must be a finite number.');
  if (input.note !== undefined) line(input.note, 200) ? goal.note = input.note.trim() : fail('Goal note must be one line of up to 200 characters.');
  goal.source = source;
  goal.updatedAt = now();
  return { goal, issues };
}

// Installation config: <DATA_DIR>/autonomy.json or ORBIT_AUTONOMY_CONFIG. Missing file = empty config;
// invalid parts are dropped one by one and reported, never thrown.
export function readInstallConfig(path, { read = p => readFileSync(p, 'utf8') } = {}) {
  const issues = [];
  let raw;
  try { raw = read(path); } catch (error) { return { config: {}, issues: error?.code === 'ENOENT' ? [] : ['The autonomy config file could not be read.'] }; }
  if (typeof raw !== 'string' || raw.length > MAX_FILE) return { config: {}, issues: ['The autonomy config file is too large.'] };
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return { config: {}, issues: ['The autonomy config file is not valid JSON.'] }; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { config: {}, issues: ['The autonomy config must be a JSON object.'] };
  const config = {};
  const goals = parsed.goals;
  if (goals !== undefined) {
    config.goals = {};
    const take = (key, value) => {
      const { goal, issues: found } = normalizeGoal(value, { strict: false, source: 'install', now: () => 0 });
      issues.push(...found.map(x => `goals.${key === DEFAULT_KEY ? 'default' : key}: ${x}`));
      if (goal) config.goals[key] = goal;
    };
    if (goals?.default !== undefined) take(DEFAULT_KEY, goals.default);
    if (goals?.projects && typeof goals.projects === 'object' && !Array.isArray(goals.projects)) {
      for (const [key, value] of Object.entries(goals.projects).slice(0, 200)) {
        if (validProjectKey(key)) take(key, value);
        else issues.push('goals.projects: an invalid project key was ignored.');
      }
    }
  }
  const object = value => value && typeof value === 'object' && !Array.isArray(value);
  if (parsed.night !== undefined) {
    if (!object(parsed.night)) issues.push('night must be an object.');
    else {
      const n = parsed.night;
      if (n.from !== undefined && !validTime(n.from)) issues.push('night.from must be HH:MM.');
      if (n.to !== undefined && !validTime(n.to)) issues.push('night.to must be HH:MM.');
      if (sameTime(n.from, n.to)) issues.push('night.from and night.to must differ.');
      if (n.tz !== undefined && !validZone(n.tz)) issues.push('night.tz is not a known time zone.');
      if (n.maxRuns !== undefined && !(Number.isInteger(n.maxRuns) && n.maxRuns >= 0 && n.maxRuns <= 50)) issues.push('night.maxRuns must be an integer from 0 to 50.');
      config.night = normalizeNight(n);
    }
  }
  if (parsed.intake !== undefined) {
    if (!object(parsed.intake)) issues.push('intake must be an object.');
    else {
      config.intake = {};
      for (const key of ['reports', 'checks']) {
        if (parsed.intake[key] === undefined) continue;
        if (typeof parsed.intake[key] === 'boolean') config.intake[key] = parsed.intake[key];
        else issues.push(`intake.${key} must be true or false.`);
      }
    }
  }
  if (parsed.summary !== undefined) {
    const d = parsed.summary;
    if (!object(d)) issues.push('summary must be an object.');
    else {
      if (d.at !== undefined && !validTime(d.at)) issues.push('summary.at must be HH:MM.');
      if (d.tz !== undefined && !validZone(d.tz)) issues.push('summary.tz is not a known time zone.');
      config.summary = { ...(validTime(d.at) ? { at: String(d.at).trim().padStart(5, '0') } : {}), ...(validZone(d.tz) ? { tz: d.tz } : {}), ...(d.off === true ? { off: true } : {}) };
    }
  }
  if (parsed.schedule !== undefined) {
    if (['always', 'night', 'manual'].includes(parsed.schedule)) config.schedule = parsed.schedule;
    else issues.push('schedule must be always, night or manual.');
  }
  return { config, issues };
}

// The installation file lives in the worker's own data dir. ORBIT_AUTONOMY_CONFIG is honoured only inside it,
// so a hosted tenant never inherits an administrator's file (and its project keys) through the environment.
export function configPath(dir, env = process.env) {
  const fallback = join(dir, 'autonomy.json');
  const wanted = env.ORBIT_AUTONOMY_CONFIG;
  if (!wanted) return fallback;
  const full = resolve(dir, wanted);
  const rel = relative(resolve(dir), full);
  return rel && !rel.startsWith('..') && !isAbsolute(rel) ? full : fallback;
}

export const validProjectKey = key => typeof key === 'string' && (key === DEFAULT_KEY || (key.length <= 100 && /^[\w.@-]+$/u.test(key) && key !== '_root'));

// state: owner-set goals by project key ('*' = installation default); file: goals from the installation config.
export function resolveGoal(project, { state = {}, file = {} } = {}) {
  return state[project] || file[project] || state[DEFAULT_KEY] || file[DEFAULT_KEY] || FALLBACK_GOAL;
}

// Legacy items carry only depositImpact; it is their impact.
export const impactOf = item => finite(item.impact) ? item.impact : finite(item.depositImpact) ? item.depositImpact : 0;

// Unit-free expected value: log1p of the share of the goal this item is expected to deliver (diminishing returns,
// so an inflated estimate buys little), times confidence over effort. `value` is what minScore compares;
// the project weight only orders projects. Recurring signals (the same problem reported again) rise a little.
export function scoreItem(item, goal) {
  const confidence = finite(item.confidence) ? Math.min(1, Math.max(0.1, item.confidence)) : 0.5;
  const cost = EFFORT_COST[item.effort] || EFFORT_COST.M;
  const share = Math.log1p(Math.max(0, impactOf(item)) / goal.target);
  const recurring = 1 + 0.1 * Math.min(Math.max((item.seen || 1) - 1, 0), 5);
  const value = share * confidence / cost;
  const round = x => Math.round(x * 10_000) / 10_000;
  return { score: round(goal.weight * value * recurring), value: round(value), share: round(share), weight: goal.weight, confidence, cost, recurring };
}

export function explainScore(item, goal, parts = scoreItem(item, goal)) {
  return `score ${parts.score} = weight ${parts.weight} x log1p(${impactOf(item)}/${goal.target} of "${goal.metric}") ${parts.share} x confidence ${parts.confidence} / effort ${item.effort || 'M'}${parts.recurring > 1 ? ` x recurring ${parts.recurring}` : ''}`;
}
