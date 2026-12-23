// Cheap, deterministic intent classifier for a leader turn (docs/specs/dynamic-context.md §3.3).
// Structural signals (who sent the turn) win over words. Words of every locale are merged: the owner's
// language does not follow ORBIT_LANG. Non-English keywords live in src/locales/<lang>/context.mjs.
import { LOCALES, data } from '../../i18n.mjs';

export const KINDS = Object.freeze(['heartbeat', 'wakeup', 'report', 'ticket', 'infra', 'strategy', 'project', 'chatter', 'unknown']);

const EN = {
  ticket: /\b(?:tickets?|players?|support|complain\w*|bug ?reports?|users? (?:says?|writes?|reports?)|customer)\b/i,
  infra: /\b(?:servers?|deploy\w*|restart\w*|systemd|disk|cpu|ram|nginx|docker|ssh|backups?|logs?|quota|limits?|subscription|uptime|outage|crash\w*|vps|host)\b/i,
  strategy: /\b(?:strateg\w*|plans?|planning|roadmap|priorit\w*|ideas?|marketing|launch\w*|goals?|forecast\w*|growth|vision|proposals?|brainstorm\w*|think about)\b/i,
  action: /\b(?:fix\w*|implement\w*|add|build|check|look at|make|create|update|refactor\w*|test|debug|investigate|find|write|run|merge|ship|review|status|progress|where is|what about|why|when)\b/i,
  // Only explicit greetings and thanks: "ok", "go", "yes, start it" are continuations of work, not small talk.
  chatter: /^(?:hi|hey|hello|thanks?|thank you|thx|good (?:night|morning|evening)|gn|gm|how are you|how's it going|lol|haha)\b(?:[\s,!.?)]+\p{L}{1,12}){0,3}[\s!.?)]*$/iu,
  posts: /\b(?:posts?|channel|publish\w*|announce\w*)\b/i,
};

// Locale patterns are RegExp values in the catalog; a missing or invalid one is ignored.
function patterns(key) {
  const out = [EN[key]];
  for (const lang of LOCALES) {
    if (lang === 'en') continue;
    const value = data(`context.intent.${key}`, null, { ORBIT_LANG: lang });
    if (value instanceof RegExp) out.push(value);
  }
  return out;
}
const cache = new Map();
const hits = (key, text) => {
  if (!cache.has(key)) cache.set(key, patterns(key));
  return cache.get(key).some(re => re.test(text));
};

const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Word-boundary match that also works for non-Latin names: `app` does not match `apple`.
export function mentions(text, name) {
  if (typeof name !== 'string' || name.length < 2) return false;
  return new RegExp(`(?<![\\p{L}\\p{N}_-])${escape(name)}(?![\\p{L}\\p{N}_-])`, 'iu').test(text);
}

// projects: known project keys; cards: optional provider with match(text) -> keys (track A, §4).
export function detectProjects(text, { projects = [], cards = null } = {}) {
  const found = [];
  try { for (const key of cards?.match?.(text) || []) if (projects.includes(key)) found.push(key); } catch { /* provider is optional */ }
  for (const key of projects) if (key !== '_root' && mentions(text, key)) found.push(key);
  return [...new Set(found)];
}

const wantsFor = (kind, text) => ({
  dispatch: kind !== 'chatter',
  posts: hits('posts', text),
  autonomy: ['heartbeat', 'wakeup', 'strategy', 'project', 'unknown'].includes(kind) ? 'full'
    : kind === 'report' ? 'compact' : 'waiting',
  usage: !['chatter', 'ticket'].includes(kind),
});

// meta: task.orchestra. own: project keys the turn structurally belongs to (planned, source, return project).
// Pass the owner's original text (task.prompt), not the bot-wrapped prompt: restart and worktree notes would read as infra.
// confidence: 'high' only for structural kinds and explicit greetings; a keyword hit is 'keyword'; nothing matched is 'low'.
export function classifyIntent(query, meta = {}, { projects = [], cards = null, own = [] } = {}) {
  const text = String(query || '').slice(0, 4000);
  const named = detectProjects(text, { projects, cards });
  const mine = [...new Set([...own.filter(key => typeof key === 'string' && key && key !== '_root'), ...named])];
  const done = (kind, confidence, signals) => ({ kind, projects: mine, wants: wantsFor(kind, text), confidence, signals });
  if (meta.heartbeat) return done('heartbeat', 'high', ['meta.heartbeat']);
  if (meta.deliveryId) return done('wakeup', 'high', ['meta.deliveryId']);
  if (meta.workerNotice || meta.from) return done('report', 'high', [meta.workerNotice ? 'meta.workerNotice' : 'meta.from']);
  const trimmed = text.trim();
  const signals = ['ticket', 'infra', 'strategy'].filter(key => hits(key, trimmed));
  const action = hits('action', trimmed);
  if (named.length) signals.push('project');
  if (!signals.length && !action && trimmed.length <= 80 && hits('chatter', trimmed)) return done('chatter', 'high', ['greeting']);
  if (!signals.length && !action) return done('unknown', 'low', []);
  // Priority: a ticket is a concrete case even when it names servers or plans; infra before strategy.
  const kind = signals.includes('ticket') ? 'ticket' : signals.includes('infra') ? 'infra'
    : signals.includes('strategy') ? 'strategy' : 'project';
  const mixed = signals.filter(key => key !== 'project').length >= 2 && trimmed.length > 400;
  return done(kind, mixed ? 'low' : 'keyword', action ? [...signals, 'action'] : signals);
}
