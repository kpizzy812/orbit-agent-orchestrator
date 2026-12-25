// Assembly of the leader preamble (docs/specs/dynamic-context.md §3).
// Pure functions: orchestra.mjs collects named blocks once, this module decides what goes where.
import { createHash } from 'node:crypto';
import { terms } from '../memory-text.mjs';
import { mentions } from './intent.mjs';
import { BUDGET, clip, estimateTokens } from './budget.mjs';

export const MODES = Object.freeze(['off', 'shadow', 'on']);
function modeOf(value, fallback) {
  const v = String(value ?? '').trim().toLowerCase();
  if (MODES.includes(v)) return v;
  if (['0', 'false', 'no'].includes(v)) return 'off';
  if (['1', 'true', 'yes'].includes(v)) return 'on';
  return fallback;
}
// Defaults (spec §11): the deterministic part is on; what depends on the keyword classifier or on agents following
// the report contract is measured in shadow until the logs show it is safe.
export const contextOptions = (env = process.env) => ({
  mode: modeOf(env.ORBIT_DYNAMIC_CONTEXT, 'on'),
  system: modeOf(env.ORBIT_CONTEXT_SYSTEM, 'on') === 'on',
  intent: modeOf(env.ORBIT_CONTEXT_INTENT, 'shadow'),
  compress: modeOf(env.ORBIT_REPORT_COMPRESS, 'shadow'),
  fork: modeOf(env.ORBIT_CONTEXT_FORK, 'on') === 'on',
  contract: modeOf(env.ORBIT_REPORT_CONTRACT, 'on') === 'on',
});

// Never-changing layers. With a system channel all of them go there as one byte-stable prefix (cache-friendly);
// without it, `dispatch` and `posts` may be left out by intent.
export const STABLE = Object.freeze(['memoryRules', 'soul', 'turnOverride', 'brevity', 'posts', 'voiceCode', 'approval', 'routing', 'parallel', 'heavy', 'giveResult', 'shift', 'personaCore', 'autonomyHelp', 'agentHelp']);
const DISPATCH = new Set(['routing', 'parallel', 'heavy', 'autonomyHelp']);

export const fingerprint = value => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex').slice(0, 16);

// Text before the {placeholder} of an existing translated string, without its trailing "label:" sentence.
// Reuses the shipped translations verbatim instead of duplicating long prompt texts.
const SENTINEL = '\u0000';
export function stableHead(render) {
  const head = String(render(SENTINEL)).split(SENTINEL)[0];
  return head.replace(/[^.!?:\n]*:\s*$/u, '').trim();
}

// --- Session roster (§3.5) -------------------------------------------------------------------------------
const RECENT_MS = 6 * 3_600_000;
export function selectRoster(sessions, projects, now, limit = BUDGET.rosterEntries) {
  const wanted = new Set(projects || []);
  const live = x => Boolean(x.running || x.queued);
  const rank = x => (live(x) ? 0 : wanted.has(x.project) ? 1 : 2);
  // Unknown age counts as recent: hiding a session must be a decision, not an accident of missing data.
  const recent = x => !Number.isFinite(x.updatedAt) || x.updatedAt >= now - RECENT_MS;
  const chosen = sessions.filter(x => live(x) || wanted.has(x.project) || recent(x))
    // Unknown age sorts last among idle entries, so it never pushes out sessions known to be recent.
    .sort((a, b) => rank(a) - rank(b) || (Number.isFinite(b.updatedAt) ? b.updatedAt : 0) - (Number.isFinite(a.updatedAt) ? a.updatedAt : 0));
  // Running and queued sessions are never cut; the cap applies to the idle ones (named projects first).
  let idle = 0;
  const keep = chosen.filter(x => live(x) || idle++ < limit);
  const ids = new Set(keep.map(x => x.id));
  const entries = keep.map(({ id, project, agent, title, running, queued, action, model, effort }) => ({
    id, project, agent,
    ...(title ? { title: clip(String(title).replace(/\s+/g, ' '), 60) } : {}),
    ...(running ? { running: true } : {}), ...(queued ? { queued } : {}),
    ...(action ? { action: clip(String(action).replace(/\s+/g, ' '), 80) } : {}),
    ...(model && model !== 'default' ? { model } : {}), ...(effort && effort !== 'default' ? { effort } : {}),
  }));
  return { entries, hidden: sessions.filter(x => !ids.has(x.id)).length };
}

// --- Memory filters (§3.6) -------------------------------------------------------------------------------
const PINNED = /^(?:global )?#\d+ \w+ v\d+(?: ↑#\d+)? \*/;
// keep(line) for the leader's own memory recall. A card about another project that does not name the turn's
// projects is noise when the turn is about specific projects (by name or structure). Strategy turns keep all.
export function memoryFilter(intent, query, projects, { byKind = false } = {}) {
  const wanted = intent?.projects || [];
  const others = projects.filter(key => key !== '_root' && !wanted.includes(key));
  const asked = new Set(terms(String(query || ''), 2048));
  return line => {
    const text = String(line);
    if (PINNED.test(text)) return true;
    if (byKind && intent?.kind === 'chatter') {
      const own = new Set(terms(text, 400));
      let common = 0;
      for (const term of asked) if (own.has(term)) common++;
      return common >= 2;
    }
    if (!wanted.length || intent?.kind === 'strategy') return true;
    return !others.some(key => mentions(text, key)) || wanted.some(key => mentions(text, key));
  };
}

// --- Autonomy (§3.4) -------------------------------------------------------------------------------------
// The owner's pending approvals are a separate block that is never trimmed; this is the rest.
export function autonomyData(info, mode = 'full') {
  if (!info || typeof info !== 'object') return null;
  const { waiting, ...rest } = info;
  if (mode === 'waiting') return null;
  if (mode === 'compact') {
    return { enabled: rest.enabled, ...(rest.shift ? { shift: rest.shift } : {}), due: rest.due,
      backlog: (rest.backlog || []).slice(0, 6).map(({ id, project, title, status }) => ({ id, project, title: clip(title || '', 80), status })) };
  }
  return rest;
}

// --- Selection (§3.4, §6) --------------------------------------------------------------------------------
// blocks: [{ id, text, live?, intent? }] in legacy order; `intent` is the block's variant when intent selection
// applies (undefined: same text, null: left out). system:true moves STABLE blocks into the system text.
export function assemble(blocks, intent, { system = false, byIntent = false } = {}) {
  const low = !intent || intent.confidence === 'low';
  const wants = intent?.wants || {};
  const prompt = [], stable = [], dropped = [];
  for (const block of blocks) {
    const text = byIntent && block.intent !== undefined ? block.intent : block.text;
    if (!text) { if (block.text) dropped.push(block.id); continue; }
    if (STABLE.includes(block.id)) {
      if (system) { stable.push({ ...block, text }); continue; }
      const off = byIntent && !low && ((DISPATCH.has(block.id) && !wants.dispatch) || (block.id === 'posts' && !wants.posts));
      if (off) { dropped.push(block.id); continue; }
    }
    prompt.push({ ...block, text });
  }
  // Budget for the dynamic part: trim project memory, then autonomy, then the roster tail. Core is never cut.
  let size = prompt.filter(b => b.live).reduce((n, b) => n + b.text.length, 0);
  for (const [id, cap] of [['projectMemory', BUDGET.projectMemory], ['autonomy', BUDGET.autonomy], ['sessions', BUDGET.roster]]) {
    for (const block of prompt.filter(b => b.live && b.id.startsWith(id))) {
      if (size <= BUDGET.dynamic) break;
      if (block.text.length <= cap) continue;
      size -= block.text.length - cap;
      block.text = clip(block.text, cap);
      dropped.push(`${block.id}:trimmed`);
    }
  }
  return { text: prompt.map(b => b.text).join('\n'), systemText: stable.map(b => b.text).join('\n'), dropped,
    kept: prompt.map(b => b.id), stable: stable.map(b => b.id) };
}

export const sizes = text => ({ chars: String(text || '').length, tokens: estimateTokens(text) });
