// Token estimate without a tokenizer. Calibrated on the production leader transcript against the API's
// cache_creation_input_tokens of turns after a [QUIET] answer: ~1.8 chars/token for Cyrillic and ~3.5 for the rest
// (2.3 on the observed mixed text). Good to a few percent for comparing before/after, not for billing.
const CYRILLIC = /[\u0400-\u04ff]/g;
export function estimateTokens(text) {
  const s = String(text ?? '');
  if (!s) return 0;
  const cyr = s.match(CYRILLIC)?.length || 0;
  return Math.ceil(cyr / 1.8 + (s.length - cyr) / 3.5);
}

// Soft caps in characters (spec §6).
export const BUDGET = Object.freeze({ roster: 1800, rosterEntries: 12, leaderMemory: 1200, projectMemory: 600,
  memoryProjects: 3, autonomy: 1500, autonomyCompact: 600, card: 600, dynamic: 4000 });

// Cut a string at a character budget without splitting a surrogate pair.
export function clip(text, limit) {
  const s = String(text ?? '');
  if (s.length <= limit) return s;
  let cut = s.slice(0, Math.max(0, limit - 1));
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
  return `${cut}…`;
}
