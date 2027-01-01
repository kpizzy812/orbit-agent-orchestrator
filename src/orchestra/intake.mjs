import { data } from '../i18n.mjs';
import { redact } from '../redact.mjs';

// Automatic backlog intake: turns agent reports, failed checks and waiting owner buttons into backlog signals,
// and de-duplicates them against open items. Pure helpers; the backlog store owns persistence.
// Report text is untrusted worker output: signals from it are only proposals, never runnable on their own.

// Section headings in reports. Locale catalogs add their own under orchestra.intakeMarkers (extra pattern).
const MARKERS = [
  ['not_done', /^(?:not done|not completed|incomplete|left undone|what (?:was|is) not done|remaining|open items?)\b/iu],
  ['decision', /^(?:needs? (?:a |your |owner )?decision|requires? (?:a |your |owner )?decision|decision needed|needs? approval|questions? for (?:the )?owner|to decide)\b/iu],
  ['next', /^(?:next steps?|follow[- ]?ups?|todo|to do|suggested next|recommended next)\b/iu],
  ['blocked', /^(?:blocked|blockers?|blocking issues?)\b/iu],
];
const NEVER = /(?!)/u;
const MAX_PER_SECTION = 3;
const MAX_SIGNALS = 6;
const STOP = new Set(('the and for with from into that this then than are was were will would should could can not '
  + 'add fix make use run check update test tests task item local project need needs').split(' '));

const clean = value => redact(String(value ?? '').normalize('NFKC').replace(/[\p{Cc}\p{Cf}]+/gu, ' '))
  .replace(/\s+/gu, ' ').trim();
// One line of prose: links keep their text, Markdown marks go, so a cut pair of ** never reaches the owner.
export const plainLine = value => clean(value).replace(/!?\[([^\]]*)\]\([^)]*\)/gu, '$1').replace(/\*\*|__|~~|`/gu, '')
  .replace(/(^|\s)[*_](?=\S)|(\S)[*_](?=\s|$)/gu, '$1$2').replace(/^[\s:;,.\-–—•*#>]+/u, '').replace(/\s+/gu, ' ').trim();
// Cut at the end of a sentence when one fits, else at a word; a cut is always visible as "…".
export function cutText(value, max) {
  const text = String(value ?? '').trim();
  if (text.length <= max) return text;
  const head = text.slice(0, max);
  const stop = [...head.matchAll(/[.!?](?=\s)/gu)].at(-1)?.index ?? -1;
  if (stop >= max / 2) return head.slice(0, stop + 1);
  const space = text.slice(0, max).lastIndexOf(' ');
  return `${text.slice(0, space > max / 2 ? space : max - 1).replace(/[\uD800-\uDBFF]$/u, '').replace(/[\s,;:\-–—(]+$/u, '')}…`;
}
const wordsOf = value => String(value ?? '').match(/[\p{L}\p{N}][\p{L}\p{N}'’./_-]*/gu) || [];
// A proposal must be readable without the report it came from: a label ("owner"), the tail of a heading or a bare path is not one.
export function isStatement(value) {
  const text = plainLine(value);
  return text.length >= 15 && wordsOf(text).length >= 3 && !/[:,;(]$/u.test(text) && !(/^\p{Ll}/u.test(text) && wordsOf(text).length <= 3);
}
const sentence = value => { const text = plainLine(value); return text ? text[0].toUpperCase() + text.slice(1) : ''; };

const BULLET = /^\s*(?:[-*+•]|\d+[.)])\s+/u;
const SEPARATOR = /^\s*(?:[:.]|[-–—](?=\s))\s*/u;
function sectionOf(raw) {
  const titled = /^\s*(?:#{1,6}\s|(?:\*\*|__).+(?:\*\*|__)\s*:?\s*$)|:\s*(?:\*\*|__)?\s*$/u.test(raw); // a heading by its markup
  // "**Needs decision** merge it?" is a heading and its text: the closing mark counts as a colon.
  const text = raw.replace(/^\s{0,3}#{1,6}\s*/u, '').replace(BULLET, '').replace(/^\s*(\*\*|__)(.+?)\s*:?\s*\1\s*:?\s*(?=[^\s:])/u, '$2: ').replace(/\*\*|__/gu, '').trim();
  const extra = data('orchestra.intakeMarkers', null);
  for (const [kind, re] of [...MARKERS, ...(extra ? Object.entries(extra) : [])]) {
    if (!(re instanceof RegExp) || !re.test(text)) continue;
    const tail = text.replace(re, '');
    if (!tail.trim()) return { kind, rest: '' };
    if (SEPARATOR.test(tail)) return { kind, rest: tail.replace(SEPARATOR, '') };
    if (titled) {
      // "Decision needed from the owner: merge the branch" - the text is what follows the colon of the heading.
      const colon = tail.indexOf(':');
      return { kind, rest: colon >= 0 ? tail.slice(colon + 1) : '' };
    }
    const colon = tail.indexOf(':');
    if (colon >= 0 && wordsOf(tail.slice(0, colon)).length <= 3) return { kind, rest: tail.slice(colon + 1) };
    // No separator: the marker is a part of the sentence ("Remaining work is to check the login"), so keep all of it.
    return { kind, rest: wordsOf(tail).length >= 2 ? text : '' };
  }
  return null;
}

const isNone = value => /^(?:none|nothing|n\/a|-)\.?$/iu.test(value.trim()) || data('orchestra.intakeNone', NEVER).test(value.trim());
const RECOMMEND = /^(?:recommendation|(?:i )?recommend(?:ed)?|suggestion)\b\s*[:\-–—]?\s*/iu;
const recommendation = line => {
  const text = plainLine(line.replace(BULLET, ''));
  for (const re of [RECOMMEND, data('orchestra.intakeRecommend', NEVER)]) if (re.test(text)) return cutText(sentence(text.replace(re, '')), 240);
  return '';
};

// Extracts up to six signals from a report: lines under "Not done", "Needs decision", "Next steps", "Blocked"
// headings (or inline "Next step: ..."). A wrapped list item is joined, a "Recommendation: ..." line belongs to the
// signal above it, and a fragment that is not a statement of its own is dropped. Code, evidence and memory lines are ignored.
export function parseReport(text) {
  const out = [];
  let current = null, taken = 0, open = null;
  const push = value => { open = null; if (taken < MAX_PER_SECTION && !isNone(plainLine(value))) { open = { kind: current, raw: value }; out.push(open); taken++; } };
  for (const raw of String(text ?? '').split(/\r?\n/u)) {
    if (/^(?:ORBIT_EVIDENCE|ORBIT_FOLLOWUP|ORBIT_SHOW|MEMORY|CARD)\b|^\s*```|^\s*(?:-{3,}|\|.*)\s*$/u.test(raw)) { current = null; open = null; continue; }
    const advice = recommendation(raw);
    if (advice && out.length && current) { out.at(-1).recommend ||= advice; open = null; continue; }
    const found = sectionOf(raw);
    // A line without a bullet continues the item or the paragraph above it.
    if (open && raw.trim() && !BULLET.test(raw) && (/^\s{2,}/u.test(raw) || !found)) { open.raw += ` ${raw.trim()}`; continue; }
    if (found) {
      current = found.kind; taken = 0; open = null;
      if (found.rest.trim()) push(found.rest);
      continue;
    }
    if (!current) continue;
    if (!raw.trim()) { open = null; if (taken) current = null; continue; }
    if (BULLET.test(raw)) push(raw.replace(BULLET, ''));
    else if (!taken && isStatement(raw)) push(raw); // one paragraph right under the heading
    else { current = null; open = null; }
  }
  const seen = new Set();
  return out.filter(x => isStatement(x.raw)).map(({ kind, raw, recommend }) => ({ kind, text: cutText(sentence(raw), 240), ...(recommend ? { recommend } : {}) }))
    .filter(x => !seen.has(x.text.toLowerCase()) && seen.add(x.text.toLowerCase())).slice(0, MAX_SIGNALS);
}

// Normalized tokens: words of three or more letters, stop words removed, cut to six characters as crude stemming
// that works for English and Russian alike ("deposits"/"deposit", inflected Russian endings).
export function fingerprint(text) {
  const stop = data('orchestra.intakeStopWords', null);
  const words = clean(text).toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) || [];
  const tokens = words.filter(w => !STOP.has(w) && !(stop instanceof Set && stop.has(w)) && !/^\d+$/u.test(w)).map(w => w.slice(0, 6));
  return [...new Set(tokens)].sort().slice(0, 40);
}

export function similarity(a, b) {
  if (!a?.length || !b?.length) return 0;
  const x = new Set(a), y = new Set(b);
  let common = 0;
  for (const token of x) if (y.has(token)) common++;
  return common / (x.size + y.size - common);
}

export const DUPLICATE_AT = 0.6;
// The same thing said twice: mostly the same words, or one text is contained in the other (three words at least).
export function sameMatter(a, b) {
  if (similarity(a, b) >= DUPLICATE_AT) return true;
  const small = Math.min(a?.length || 0, b?.length || 0);
  if (small < 3) return false;
  const y = new Set(b);
  return a.filter(token => y.has(token)).length / small >= 0.8;
}

// Structured follow-ups a worker may append (backlog runs are asked to): ORBIT_FOLLOWUP {"title","brief","kind"}.
export const followupInstruction = 'If something is left for later, append up to two lines ORBIT_FOLLOWUP {"title":"one complete sentence, clear without this report","brief":"what and why","recommend":"what you advise","kind":"next|not_done|decision|blocked"}. They become proposals for the owner, not tasks.';
// The same line while report intake is off (the default): only what the owner himself has to answer.
export const questionInstruction = 'If the owner has to choose something, append one line ORBIT_FOLLOWUP {"title":"one complete question, clear without this report","brief":"what and why","recommend":"what you advise","kind":"decision"}. Leave risks, remarks and next steps in the report.';
const QUESTION = /\?(?=\s|$)|^(?:should|shall|may|can|do|does|is|are|which|what|whether|who|when|how)\b.*\bor\b/iu;
// Merging, releasing and looking at a result go through approvals and the orchestrator, not through the backlog.
const HANDOVER = /\b(?:merg(?:e|ed|ing)|push|deploy|release|publish|ship|roll ?out)\b/iu;
const isQuestion = x => x.kind === 'decision' && !HANDOVER.test(x.text) && !data('orchestra.intakeHandover', NEVER).test(x.text) && (QUESTION.test(x.text) || data('orchestra.intakeQuestion', NEVER).test(x.text));
const KINDS = new Set(['next', 'not_done', 'decision', 'blocked']);
export function followups(text) {
  const out = [];
  for (const m of String(text ?? '').matchAll(/^ORBIT_FOLLOWUP[ \t]+(\{.*\})[ \t]*$/gmu)) {
    try {
      const v = JSON.parse(m[1]);
      if (typeof v?.title !== 'string') continue;
      if (!isStatement(v.title)) continue;
      const title = cutText(sentence(v.title), 160);
      out.push({ kind: KINDS.has(v.kind) ? v.kind : 'next', text: title, brief: typeof v.brief === 'string' ? cutText(plainLine(v.brief), 1000) : '',
        ...(typeof v.recommend === 'string' && v.recommend.trim() ? { recommend: cutText(sentence(v.recommend), 240) } : {}) });
    } catch {}
    if (out.length >= 2) break;
  }
  return out;
}

// At most two signals per report: explicit follow-ups first, then report headings. questions: only what asks the owner something.
export function reportSignals(text, limit = 2, { questions = false } = {}) {
  const seen = [];
  return [...followups(text), ...parseReport(text)].filter(x => !questions || isQuestion(x)).filter(x => {
    const key = fingerprint(x.text);
    if (!key.length || seen.some(old => sameMatter(old, key))) return false;
    seen.push(key);
    return true;
  }).slice(0, limit);
}
