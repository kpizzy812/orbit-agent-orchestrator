// The weekly summary: what was spent and what is left on every account, where it went, what a task costs, how much of it was
// redone or thrown away, and one to three pieces of advice with numbers. Twelve lines at most, plain words.
import { t } from '../i18n.mjs';
import { formatOwnerReset } from '../quota-owner-time.mjs';
import { PRICE_RATIO } from './usage-calibrate.mjs';
import { groupWorks } from './usage-profiles.mjs';
import { resolveOutcomes } from './usage-outcome.mjs';
import { agyGroupName } from './usage-agy.mjs';

const HOUR = 3_600_000, DAY = 24 * HOUR;
export const MAX_LINES = 12;
const MIN_COMPARE = 10;      // tasks on each side before two models are compared
const MIN_TASKS = 5;          // fewer tasks than this: the average is named, and called little data
const PRIVATE = '(private)';
const ROOT = '_root';        // the orchestrator and the chats outside a project
const share = (a, b) => (b > 0 ? a / b : 0);

// Codex names no price, so its tasks are compared by tokens: uncached input 1, output 5, cached input 0.1. An assumption
// (the ratios of the Claude price list), good for "which task was heavier", not for money.
export const tokenWeight = (tok = {}) => (tok.input || 0) * PRICE_RATIO.input + (tok.output || 0) * PRICE_RATIO.output +
  (tok.cacheRead || 0) * PRICE_RATIO.cacheRead + (tok.cacheCreation || 0) * PRICE_RATIO.cacheCreation;

// Codex runs that overlap in time form one group: the growth of the window belongs to the group, not to a run.
// -> [{ runs, start, end, gain, shared }], gain: fraction of the week, null when it cannot be told.
export function codexGroups(records) {
  const runs = records.filter((r) => r.agent === 'codex' && r.kind === 'run').sort((a, b) => a.start - b.start);
  const groups = [];
  for (const r of runs) {
    const g = groups.at(-1);
    if (g && r.start < g.end) { g.runs.push(r); g.end = Math.max(g.end, r.at); } else groups.push({ runs: [r], start: r.start, end: r.at });
  }
  for (const g of groups) {
    const from = g.runs[0].cx, to = g.runs.reduce((a, b) => (b.at > a.at ? b : a)).cx;
    g.shared = g.runs.length > 1 || Boolean(g.runs[0].cx?.shared);
    // The reset moves by seconds between readings; another window means the growth before the reset is not known.
    const sameWindow = from?.u0 != null && to?.u1 != null && Math.abs((from.r0 || 0) - (to.r1 || 0)) < 3600;
    g.gain = sameWindow ? Math.max(0, to.u1 - from.u0) : null;
  }
  return groups;
}

// The share of the week per task. Measured when the task ran alone; otherwise split by tokens, which is an estimate.
function codexCosts(works, groups) {
  const known = groups.filter((g) => g.gain != null);
  const gain = known.reduce((s, g) => s + g.gain, 0);
  const weight = known.reduce((s, g) => s + g.runs.reduce((a, r) => a + tokenWeight(r.tok), 0), 0);
  const perToken = gain > 0 && weight > 0 ? gain / weight : null;
  const shared = groups.some((g) => g.shared || g.gain == null);
  return { gain: known.length ? gain : null, shared, week: (tok) => (perToken == null ? null : tokenWeight(tok) * perToken) };
}

const table = (list, key, value) => {
  const map = new Map();
  for (const w of list) {
    const k = key(w), row = map.get(k) || { key: k, n: 0, sum: 0 };
    row.n++;
    row.sum += value(w);
    map.set(k, row);
  }
  return [...map.values()].sort((a, b) => b.sum - a.sum);
};
const modelOf = (w) => `${w.agent === 'claude' ? w.family : w.model || w.agent}${w.effort ? ` ${w.effort}` : ''}`;
const tokensOf = (list) => list.reduce((s, w) => ({ input: s.input + w.tok.input + w.tok.cacheCreation, cacheRead: s.cacheRead + w.tok.cacheRead }), { input: 0, cacheRead: 0 });

// records: ledger.all(). accounts: [{ name, week: { used, resetsAt, estimate } | null }], Codex included.
export function weekSnapshot({ records, accounts = [], now = Date.now(), days = 7, hidden = () => false, shared = [] }) {
  const since = now - days * DAY;
  const recent = records.filter((r) => r.at >= since);
  const all = groupWorks(recent);
  const outcomes = resolveOutcomes(all, recent, shared);
  const of = (agent) => [...all.values()].filter((w) => w.agent === agent);
  const isLead = (w) => w.type === 'lead' || w.project === ROOT;
  const part = (list, value) => {
    const tasks = list.filter((w) => !isLead(w));
    const total = list.reduce((s, w) => s + value(w), 0);
    const marked = (name) => tasks.filter((w) => outcomes.get(w.key) === name);
    return { total, tasks: tasks.length, projects: table(list, (w) => (isLead(w) ? ROOT : w.project && hidden(w.project) ? PRIVATE : w.project), value), models: table(tasks.filter((w) => value(w) > 0), modelOf, value),
      lead: list.filter(isLead).reduce((s, w) => s + value(w), 0), leadTurns: list.filter(isLead).length,
      rework: marked('rework').reduce((s, w) => s + value(w), 0), discarded: marked('discarded').reduce((s, w) => s + value(w), 0),
      known: tasks.filter((w) => outcomes.has(w.key)).length, tokens: tokensOf(list) };
  };
  const claude = part(of('claude'), (w) => w.ownUsd);
  const codexWorks = of('codex'), cost = codexCosts(codexWorks, codexGroups(recent));
  const codex = { ...part(codexWorks, (w) => tokenWeight(w.tok)), gain: cost.gain, shared: cost.shared, week: cost.week({ input: 1 }) };
  const agy = part(of('agy'), (w) => tokenWeight(w.tok));
  return { now, since, first: records[0]?.at ?? null, accounts, claude, codex, agy };
}

const usd = (v) => (v >= 10 ? `$${Math.round(v)}` : `$${v.toFixed(1)}`);
const pct = (v) => `${Math.round(v * 100)}%`;
const fine = (v) => `${v >= 0.1 ? Math.round(v * 100) : Number((v * 100).toFixed(1))}%`;
const millions = (n) => (n >= 1e6 ? `${Math.round(n / 1e6)}M` : `${Math.round(n / 1e3)}k`);
const projectName = (key) => (key === ROOT ? t('orchestrator and general chats') : key === PRIVATE ? t('private projects') : key || t('no project'));

const spentOf = (w) => w?.estimate ?? (w?.stale ? null : w?.used);
// An account with groups (Antigravity: one quota per model family) stays on one line.
function accountLine(a, tz) {
  if (a.groups) return a.groups.length ? `${a.name}: ${a.groups.map((g) => accountLine({ name: agyGroupName(g.name), week: g.week }, tz)).join(' · ')}` : t('{account}: no data', { account: a.name });
  const w = a.week, used = spentOf(w);
  if (used == null) return t('{account}: no fresh reading of the week', { account: a.name });
  const reset = formatOwnerReset(w.resetsAt, tz);
  return `${t('{account}: {used} of the week spent, {left} left', { account: a.name, used: `${w.estimate != null ? '≈' : ''}${pct(used)}`, left: pct(1 - used) })}${reset ? ` · ${t('resets')} ${reset}` : ''}`;
}
const projectsLine = (part, label) => {
  const top = part.projects.slice(0, 4), rest = part.projects.slice(4).reduce((s, p) => s + p.sum, 0);
  return `${label} ${[...top.map((p) => `${projectName(p.key)} ${pct(share(p.sum, part.total))}`), ...(rest > 0 ? [`${t('the rest')} ${pct(share(rest, part.total))}`] : [])].join(', ')}`;
};
const few = (n) => (n < MIN_TASKS ? `, ${t('little data')}` : '');

function advice(snap) {
  const { claude, codex, accounts, now } = snap, out = [];
  // A week that ends before its reset.
  for (const a of accounts.flatMap((x) => (x.groups ? x.groups.map((g) => ({ name: `${x.name} ${agyGroupName(g.name)}`, week: g.week })) : [x]))) {
    const w = a.week, used = spentOf(w);
    if (used == null || !w.resetsAt || w.resetsAt <= now) continue;
    const gone = 1 - (w.resetsAt - now) / (7 * DAY);
    if (used < 0.3 || gone < 0.02 || used <= gone * 1.2) continue;
    out.push({ rank: used / gone, text: t('{account}: {used} is spent and only {gone} of the week has passed. {left} is left until the reset: keep it for the tasks that need it.', { account: a.name, used: pct(used), gone: pct(gone), left: pct(1 - used) }) });
  }
  const cached = (p) => share(p.tokens.cacheRead, p.tokens.cacheRead + p.tokens.input);
  if (codex.tokens.input > 1e6 && cached(codex) < 0.5) out.push({ rank: 50, text: t('Codex takes only {share} of its input from the cache{claude}: {tokens} went through at full weight. Check the cache in the proxy first.',
    { share: pct(cached(codex)), claude: claude.tokens.cacheRead > 1e6 ? ` (${t('Claude: {share}', { share: pct(cached(claude)) })})` : '', tokens: millions(codex.tokens.input) }) });
  const wasted = claude.rework + claude.discarded;
  if (share(wasted, claude.total) > 0.1) out.push({ rank: 5, text: t('{share} of the Claude spend went to work that was redone or dropped: agree on the result before a long task.', { share: pct(share(wasted, claude.total)) }) });
  if (share(claude.lead, claude.total) > 0.25) out.push({ rank: 4, text: t('The orchestrator and general chats took {share} of the Claude spend: {n} turns, {each} each. Fewer wake-ups or a lighter model there save the most.', { share: pct(share(claude.lead, claude.total)), n: claude.leadTurns, each: usd(share(claude.lead, claude.leadTurns)) }) });
  const solid = claude.models.filter((m) => m.n >= MIN_COMPARE).map((m) => ({ ...m, each: m.sum / m.n })).sort((a, b) => b.each - a.each);
  const [dear, cheap] = [solid[0], solid.at(-1)];
  if (dear && cheap && cheap.each > 0 && dear.each / cheap.each >= 2) out.push({ rank: 3, text: t('A task on {dear} costs {a}, on {cheap} {b}: give {cheap} the simple ones. The tasks differ, so compare similar ones.', { dear: dear.key, a: usd(dear.each), cheap: cheap.key, b: usd(cheap.each) }) });
  return out.sort((a, b) => b.rank - a.rank).slice(0, 3).map((x) => `💡 ${x.text}`);
}

export function weekText(snap, { tz } = {}) {
  const { claude, codex, agy, now, first } = snap;
  const short = first == null || now - first < 6 * DAY;
  const lines = [`📅 ${t('Limits over 7 days')}${short ? ` · ${t('little data: the journal is younger than a week')}` : ''}`];
  const accounts = snap.accounts.map((a) => accountLine(a, tz));
  lines.push(...(accounts.length > 4 ? [...accounts.slice(0, 3), accounts.slice(3).join(' · ')] : accounts));
  if (claude.total > 0) lines.push(projectsLine(claude, t('Claude, {usd} at API prices:', { usd: usd(claude.total) })));
  if (codex.tasks || codex.leadTurns) lines.push(projectsLine(codex, codex.shared ? t('Codex, roughly by tokens:') : t('Codex by tokens:')));
  else lines.push(t('Codex: no runs in the journal yet, so there is nothing to split by project.'));
  const prices = claude.models.slice(0, 3).map((m) => `${m.key} ${usd(m.sum / m.n)} (${m.n}${few(m.n)})`);
  const codexPrices = codex.week == null ? [] : codex.models.slice(0, 2).map((m) => `${m.key} ${t('roughly {pct} of the week', { pct: fine(m.sum / m.n * codex.week) })} (${m.n}${few(m.n)})`);
  if (prices.length || codexPrices.length) lines.push(`${t('An average task:')} ${[...prices, ...codexPrices].join(' · ')}`);
  const tasks = claude.tasks + codex.tasks + agy.tasks, known = claude.known + codex.known + agy.known;
  if (tasks) lines.push(known ? t('Redone: {rework}, dropped: {dropped} of the Claude spend{codex}. The result is known for {known} of {tasks} tasks.', {
    rework: usd(claude.rework), dropped: usd(claude.discarded), known, tasks,
    codex: codex.rework + codex.discarded > 0 && codex.week != null ? `, ${t('of the Codex week roughly {pct}', { pct: fine((codex.rework + codex.discarded) * codex.week) })}` : '' })
    : t('Redone and dropped: unknown, no task of {tasks} has a mark yet.', { tasks }));
  const tips = advice(snap);
  lines.push(...(tips.length ? tips : [t('No advice yet: there is too little data for a sure one.')]).slice(0, Math.max(1, MAX_LINES - lines.length)));
  return lines.slice(0, MAX_LINES).join('\n');
}
