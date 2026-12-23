// Project card provider (interface with track A, docs/specs/dynamic-context.md §4).
//   get(projectKey) -> null | { key, title?, aliases?, summary?, goals?, decisions?, updatedAt? }
//   match(text)     -> project keys named in the text (key, title or alias), best first
// Methods are synchronous and never throw. Until track A ships its provider, the stub below derives a minimal
// card from the project key and its memory cards. Pass the real provider to createOrchestra({ projectCards }).
import { mentions } from './intent.mjs';

const SUMMARY_TYPES = ['mission', 'goal'];
const DECISION_TYPES = ['decision', 'preference'];
const strip = line => String(line).replace(/^(?:global )?#\d+ \w+ v\d+(?: ↑#\d+)?(?: \*)?(?: \[\w+\])?: /, '');

export function createStubCards({ projects = () => [], memory = null } = {}) {
  const cards = (key, types, limit) => {
    try { return (memory?.cards?.({ project: key, types, limit }) || []).map(strip); } catch { return []; }
  };
  return {
    stub: true,
    get(key) {
      if (typeof key !== 'string' || !projects().includes(key)) return null;
      const summary = cards(key, SUMMARY_TYPES, 2).join(' ').slice(0, 600);
      const decisions = cards(key, DECISION_TYPES, 5).map(line => line.slice(0, 200));
      return { key, aliases: [], ...(summary ? { summary } : {}), ...(decisions.length ? { decisions } : {}) };
    },
    match(text) {
      const value = String(text || '');
      return projects().filter(key => key !== '_root' && mentions(value, key));
    },
  };
}

// Wrap any provider so a faulty one degrades to "no card" instead of breaking a turn.
export function safeCards(provider) {
  if (!provider) return null;
  return {
    get(key) { try { return provider.get?.(key) || null; } catch { return null; } },
    match(text) { try { const keys = provider.match?.(text); return Array.isArray(keys) ? keys.filter(k => typeof k === 'string') : []; } catch { return []; } },
  };
}
