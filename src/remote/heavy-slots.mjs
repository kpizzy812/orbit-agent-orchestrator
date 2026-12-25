// The heavy slots of this server. The queue of the orchestrator counts places on every server; this is the last check
// before a heavy run starts here, so a host that refused or went away never pushes this machine past its own limit.
export function createHeavySlots({ limit, live }) {
  const held = new Set(); // job keys
  const count = () => {
    for (const key of held) if (!live(key)) held.delete(key);
    return held.size;
  };
  return {
    count,
    hasRoom: () => count() < limit(),
    claim(key) {
      if (held.has(key)) return true;
      if (count() >= limit()) return false;
      held.add(key);
      return true;
    },
    release: key => { held.delete(key); },
  };
}
