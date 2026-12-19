// Keeps tool output small: every long text is cut into pages; the model asks for the next one explicitly.
export const PAGE_CHARS = Number(process.env.TOOLKIT_PAGE_CHARS) || 6000;
export const MAX_TOOL_CHARS = Number(process.env.TOOLKIT_MAX_TOOL_CHARS) || 12000; // hard cap for any single tool result

export function sliceAt(text, start, size = PAGE_CHARS) {
  const end = Math.min(text.length, start + size);
  let cut = end;
  if (end < text.length) { // prefer a paragraph/line boundary in the last 20% of the page
    const lo = start + Math.floor(size * 0.8);
    const nl = text.lastIndexOf('\n', end);
    if (nl >= lo) cut = nl + 1;
  }
  return { chunk: text.slice(start, cut), next: cut < text.length ? cut : null };
}

export function hardCap(text, max = MAX_TOOL_CHARS) {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.7), tail = max - head;
  return `${text.slice(0, head)}\n…[truncated ${text.length - max} chars]…\n${text.slice(-tail)}`;
}

// In-memory LRU of fetched documents so pages can be requested without re-downloading.
export function createDocStore(limit = 20) {
  const m = new Map();
  return {
    put(key, doc) { m.delete(key); m.set(key, doc); if (m.size > limit) m.delete(m.keys().next().value); },
    get(key) { const d = m.get(key); if (d) { m.delete(key); m.set(key, d); } return d; },
  };
}
