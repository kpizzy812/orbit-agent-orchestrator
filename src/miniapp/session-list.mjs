// The session list of the Mini App: names, repeats and the archive.
const RELAY = /^↪\s*/;
const GENERIC = /^↪\s*[\p{L}\p{N}_-]*\s*$/u; // arrow plus a bare sender name, nothing else
const DAY = 86_400_000;
export const LIST_LIMITS = { archiveMs: 5 * DAY, perProject: 8, max: 400 };

export const isRelayTitle = title => RELAY.test(String(title || ''));
export const isGenericRelay = title => GENERIC.test(String(title || '').trim());

export function relayTitle(from, text, limit = 70) {
  const topic = String(text || '').replace(/\s+/g, ' ').trim().slice(0, limit);
  return topic ? `↪ ${topic}` : `↪ ${from}`;
}

// Marks what belongs to the archive: old sessions, all but the newest of the same name in a project, and what is beyond
// the first few of a project. A running or selected session is never archived. Nothing is deleted.
export function archiveSessions(list, now = Date.now(), limits = LIST_LIMITS) {
  const seen = new Set(), count = new Map(), marks = new Map();
  for (const s of [...list].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))) {
    if (s.running || s.active) { marks.set(s, false); continue; }
    const key = `${s.project}\n${String(s.title).toLowerCase()}`, n = count.get(s.project) || 0;
    const archived = now - (s.updatedAt || 0) > limits.archiveMs || seen.has(key) || n >= limits.perProject;
    seen.add(key);
    if (!archived) count.set(s.project, n + 1);
    marks.set(s, archived);
  }
  return list.map(s => ({ ...s, archived: marks.get(s) }));
}
