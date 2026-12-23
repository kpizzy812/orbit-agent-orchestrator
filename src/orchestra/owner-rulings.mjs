// Rule-based detection of owner decisions ("don't touch it", "nonsense", "decided") in short owner replies.
// No model call: English patterns live here, other languages in the locale catalogs under data() keys
// (rulings.keep, rulings.reject, rulings.approve, rulings.rule, rulings.block). Patterns of every shipped
// locale are checked, because the owner may write in Russian while the interface language is English.
import { LOCALES, data } from '../i18n.mjs';
import { termSet } from './memory-text.mjs';

export const RULING_KINDS = ['keep', 'reject', 'approve', 'rule', 'note'];
const EN = {
  // Order matters: the first family that matches wins ("never do that" is a rule, not a rejection).
  keep: /\b(?:don'?t|do not|never) (?:touch|change|rewrite|refactor)\b|\bleave (?:it|this|that|them) (?:as is|alone|be)\b|^leave it\s*[.!]*$|\bkeep (?:it|this|that) as is\b|\bhands off\b/i,
  rule: /\b(?:stop|quit) asking\b|\b(?:don'?t|do not) (?:ask|bring (?:it|this) up|suggest (?:it|this|that)) again\b|\bnever (?:ask|suggest|propose|use|do)\b|\balways (?:use|do|ask|run|keep)\b|\bfrom now on\b/i,
  reject: /^(?:no[,.!]? )?(?:nonsense|rubbish|bullshit|garbage)\b|\bdrop (?:it|this|that)\b|\bforget (?:about )?(?:it|this|that)\b|\bwe(?:'re| are) not doing (?:it|this|that)\b|\bnot doing (?:it|this|that)\b|^no need\b|\bscrap (?:it|this|that)\b/i,
  approve: /^(?:ok[,.!]? |okay[,.!]? |yes[,.!]? )?(?:decided|settled|agreed|approved)\s*[.!]*$|\b(?:it'?s|that'?s) (?:decided|settled)\b|\bwe(?:'ll| will)? (?:do|go with) (?:it )?(?:this|that|like this|this way|that way|option \w+)\b|\blet'?s (?:do|go with) (?:it )?(?:this|that|like this|this way|that way|option \w+)\b|\bgo with (?:option )?\w+\b/i,
  // A match is cancelled by these (questions, negated or hedged decisions).
  block: /\b(?:not|isn'?t|wasn'?t|nothing'?s) (?:decided|settled|agreed)\b|\bmaybe\b|\bperhaps\b|\bshould we\b|\bwhat if\b/i,
};
const FAMILIES = ['keep', 'rule', 'reject', 'approve'];
const LIMIT = 280, LINES = 3, FIELD = 240, WORDS = 16, LEAD = 12;

function patterns(key) {
  const out = [EN[key]];
  for (const lang of LOCALES) {
    if (lang === 'en') continue;
    const value = data(`rulings.${key}`, null, { ORBIT_LANG: lang });
    if (value instanceof RegExp) out.push(value);
  }
  return out;
}
const SENSITIVE = /(?:password|passwd|passphrase|secret|token|api[ _-]?key|private[ _-]?key|authorization|cookie|bearer|otp\b|-----BEGIN|\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AIza|AKIA)|[a-z\d_+\/-]{24,}|\d{6,}|\S+@\S+\.\S+)/iu;
const sensitivePatterns = () => [SENSITIVE, ...LOCALES.filter(l => l !== 'en')
  .map(lang => data('memory.sensitive', null, { ORBIT_LANG: lang })).filter(v => v instanceof RegExp)];

// One clean line, or '' when the value is not a short, safe, well-formed string.
export function cleanLine(value, limit = FIELD) {
  if (typeof value !== 'string' || !value.isWellFormed()) return '';
  const text = value.normalize('NFKC').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').replace(/\s+/g, ' ').trim();
  if (!text || sensitivePatterns().some(re => re.test(text))) return '';
  return text.length > limit ? text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '') + '…' : text;
}

// { kind } for a short owner message that states a decision, otherwise null.
export function classifyRuling(message) {
  if (typeof message !== 'string') return null;
  const text = message.trim();
  if (!text || text.length > LIMIT || text.split(/\r?\n/).length > LINES) return null;
  if (/\?\s*$/.test(text) || /^\//.test(text)) return null;
  const flat = text.replace(/\s+/g, ' ').toLowerCase();
  if (patterns('block').some(re => re.test(flat))) return null;
  if (flat.split(' ').length > WORDS) return null;
  // The decision words must lead the message: "don't touch it, it works" is a decision,
  // "add a button and don't touch the header" is a task brief.
  for (const kind of FAMILIES) {
    if (patterns(kind).some(re => { const m = re.exec(flat); return m && m.index <= LEAD; })) return cleanLine(text) ? { kind } : null;
  }
  return null;
}

// The question a reply most likely answers: the last line with a question mark in the previous bot reply,
// otherwise its last characters.
export function subjectOf(reply) {
  if (typeof reply !== 'string' || !reply.trim()) return '';
  const lines = reply.replace(/^(?:MEMORY|CARD|ORBIT_EVIDENCE) .*$/gm, '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const sentences = lines.flatMap(line => line.split(/(?<=[.!?])\s+/));
  const question = sentences.findLast(x => /\?$/.test(x));
  const tail = question || lines.join(' ').slice(-FIELD);
  return cleanLine(tail.replace(/^[-*•\d.)\s]+/, ''), FIELD);
}

// Stemmed-term overlap of the subjects of two rulings in one project: a newer one on the same subject supersedes the older.
// Two bare replies without a subject ("don't touch it") say nothing about which thing they cover.
export function sameSubject(a, b) {
  if (!a.subject || !b.subject) return false;
  const x = termSet(a.subject, 600), y = termSet(b.subject, 600);
  let common = 0;
  for (const term of x) if (y.has(term)) common++;
  const union = x.size + y.size - common;
  // Short subjects: half of all stems shared, or two thirds of the shorter one (a paraphrase of the same question).
  return common >= 2 && union > 0 && (common / union >= 0.5 || common / Math.min(x.size, y.size) >= 0.66);
}
