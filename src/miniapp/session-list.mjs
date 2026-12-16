// The session list of the Mini App. Delegated work is recorded as a conversation whose title was only
// "↪ <sender>" in older versions: dozens of identical rows with no topic and no text. Those rows carry no
// information, so they are not listed. A relayed conversation with a real topic is kept, once.
const RELAY = /^↪\s*/;
const GENERIC = /^↪\s*[\p{L}\p{N}_-]*\s*$/u; // arrow plus a bare sender name, nothing else

export const isRelayTitle = title => RELAY.test(String(title || ''));
export const isGenericRelay = title => GENERIC.test(String(title || '').trim());

export function relayTitle(from, text, limit = 70) {
  const topic = String(text || '').replace(/\s+/g, ' ').trim().slice(0, limit);
  return topic ? `↪ ${topic}` : `↪ ${from}`;
}

export function tidySessions(list) {
  const seen = new Set();
  const out = [];
  for (const s of [...list].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))) {
    if (!s.running && isGenericRelay(s.title) && !(s.steps > 0)) continue; // no topic, no work: nothing to show
    if (isRelayTitle(s.title)) {
      const key = `${s.project}\n${s.agent}\n${s.title.trim()}`;
      if (!s.running && !(s.steps > 0) && seen.has(key)) continue; // the same relayed request once
      seen.add(key);
    }
    out.push(s);
  }
  const order = new Map(list.map((s, i) => [s, i]));
  return out.sort((a, b) => order.get(a) - order.get(b));
}
