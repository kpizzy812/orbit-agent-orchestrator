import { data } from '../i18n.mjs';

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

const clean = value => String(value ?? '').normalize('NFKC').replace(/[\p{Cc}\p{Cf}]+/gu, ' ')
  .replace(/(?:Bearer\s+|(?:token|secret|password|api[_-]?key)\s*[:=]\s*)[^\s]+/gi, '[hidden]').replace(/\s+/gu, ' ').trim();
const heading = line => line.replace(/^\s{0,3}(?:#{1,6}\s*|[-*+]\s+|\d+[.)]\s+)?(?:\*\*|__)?/u, '').replace(/(?:\*\*|__)?\s*:?\s*(?:\*\*|__)?\s*$/u, '');

function sectionOf(line) {
  const text = heading(line).trim();
  for (const [kind, re] of MARKERS) if (re.test(text)) return { kind, rest: text.replace(re, '').replace(/^\s*[:\-–—]\s*/u, '').trim() };
  const extra = data('orchestra.intakeMarkers', null);
  if (extra) for (const [kind, re] of Object.entries(extra)) if (re instanceof RegExp && re.test(text)) return { kind, rest: text.replace(re, '').replace(/^\s*[:\-–—]\s*/u, '').trim() };
  return null;
}

const isNone = value => /^(?:none|nothing|n\/a|-)\.?$/iu.test(value.trim()) || data('orchestra.intakeNone', NEVER).test(value.trim());

// Extracts up to six short signals from a report: lines under "Not done", "Needs decision", "Next steps", "Blocked"
// headings (or inline "Next step: ..."). Lines of code, evidence and memory lines are ignored.
export function parseReport(text) {
  const out = [];
  let current = null, taken = 0;
  for (const raw of String(text ?? '').split(/\r?\n/u)) {
    if (/^(?:ORBIT_EVIDENCE|MEMORY)\b|^\s*```/u.test(raw)) { current = null; continue; }
    const found = sectionOf(raw);
    if (found) {
      current = found.kind;
      taken = 0;
      if (found.rest && found.rest.length >= 6 && !isNone(found.rest)) { out.push({ kind: current, text: clean(found.rest).slice(0, 240) }); taken++; }
      continue;
    }
    if (!current) continue;
    if (!raw.trim()) { if (taken) current = null; continue; }
    const item = /^\s*(?:[-*+•]|\d+[.)])\s+(.+)$/u.exec(raw);
    if (!item) { current = null; continue; }
    if (taken >= MAX_PER_SECTION) continue;
    const value = clean(item[1]);
    if (value.length >= 6 && !isNone(value)) {
      out.push({ kind: current, text: value.slice(0, 240) });
      taken++;
    }
  }
  const seen = new Set();
  return out.filter(x => !seen.has(x.text.toLowerCase()) && seen.add(x.text.toLowerCase())).slice(0, MAX_SIGNALS);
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

// Structured follow-ups a worker may append (backlog runs are asked to): ORBIT_FOLLOWUP {"title","brief","kind"}.
export const followupInstruction = 'If something is left for later, append up to two lines ORBIT_FOLLOWUP {"title":"short local next step","brief":"what and why","kind":"next|not_done|decision|blocked"}. They become proposals for the owner, not tasks.';
const KINDS = new Set(['next', 'not_done', 'decision', 'blocked']);
export function followups(text) {
  const out = [];
  for (const m of String(text ?? '').matchAll(/^ORBIT_FOLLOWUP[ \t]+(\{.*\})[ \t]*$/gmu)) {
    try {
      const v = JSON.parse(m[1]);
      if (typeof v?.title !== 'string') continue;
      const title = clean(v.title).slice(0, 160);
      if (title.length < 6) continue;
      out.push({ kind: KINDS.has(v.kind) ? v.kind : 'next', text: title, brief: typeof v.brief === 'string' ? clean(v.brief).slice(0, 1000) : '' });
    } catch {}
    if (out.length >= 2) break;
  }
  return out;
}

// At most two signals per report: explicit follow-ups first, then report headings.
export function reportSignals(text, limit = 2) {
  const seen = new Set();
  return [...followups(text), ...parseReport(text)].filter(x => {
    const key = fingerprint(x.text).join(' ');
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, limit);
}
