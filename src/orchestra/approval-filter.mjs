import { data } from '../i18n.mjs';

// Server-side warning filter for leader send/delegate: does the task text ask to push, deploy, merge, release or
// publish something? It is a warning, not a security boundary (the real boundary is the owner's approval card).
// Language data (words) lives in locale catalogs under `orchestra.sensitive*`; the English defaults are here.
const SENSITIVE_OP = /\b(?:push|merge|deploy(?:ment)?|release|publish|production|prod|rollback|roll back)\b/iu;
// Nouns and compounds that are not an action: release notes, "production-ready", "publish-docs", "release branch".
const SENSITIVE_NEUTRAL = /\brelease[- ]notes?\b|\bchangelog\b|\brelease[- ](?:branch(?:es)?|candidate|checklist)\b|\b(?:production|prod)[- ](?:ready|like|grade)\b|\b(?:push|merge|deploy(?:ment)?|release|publish|production|prod|rollback)[-_](?:docs?|notes?|branch(?:es)?|scripts?|config|checklist|logs?|dirs?|folders?|names?|tags?|env|urls?|hosts?|files?|tests?)\b/giu;
// A negating or questioning word. Its scope runs to the end of the sentence or to a contrast word.
const SENSITIVE_NEGATION = /(?<![\p{L}\p{N}'])(?:do not|don't|dont|never|not|no|without|can't|cannot|won't|whether|can we|should we|may we|is it (?:safe|ok|okay) to|check if)(?![\p{L}\p{N}'])/giu;
// Contrast/sequence words that end the negation's scope: "don't push, but deploy".
const SENSITIVE_BOUNDARY = /(?<![\p{L}\p{N}'])(?:but|however|except|then|after|afterwards)(?![\p{L}\p{N}'])/giu;
// Words that cancel a negation ("don't forget to deploy").
const SENSITIVE_FORGET = /forget|miss/iu;
// Operation words that may form an enumeration under one negation: "do not commit, push and deploy".
const SENSITIVE_OPS = /(?:commit|push|pull|merge|deploy|release|publish|rebase|tag|build|test|upload|ship|rollback|restart|delete|migrat|fetch|clone)\p{L}*/iu;
const SENSITIVE_CONJ = /^(?:and|or|nor|either|neither|and\/or)$/iu;
const flat = text => String(text).normalize('NFKC').replace(/\p{Cf}/gu, '');
const global = re => new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g');
// Words before a script/path that make it a command to run, not a mention.
const RUN_BEFORE = /(?<![\p{L}\p{N}])(?:run|exec|execute|bash|sh|node|start|launch|call)\s*$/iu;

export function sensitiveOperation(text) {
  return data('orchestra.sensitiveOp', SENSITIVE_OP).test(flat(text));
}

// Remove mentions that are not requests: single-word code spans, file names and paths (`scripts/deploy.sh`),
// unless the text runs them ("run ./deploy.sh"). Spans with spaces are commands and stay.
function withoutMentions(body) {
  const keepRun = (m, offset, full) => (data('orchestra.sensitiveRun', RUN_BEFORE).test(full.slice(0, offset)) ? m : ' ');
  return body
    .replace(/`([^`\s]+)`/gu, (m, _inner, offset, full) => keepRun(m, offset, full))
    .replace(/(?<![\p{L}\p{N}_])(?:[\w.~-]*\/)+[\w.-]*\.[a-z0-9]{1,5}(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_])[\w-]+\.(?:sh|mjs|cjs|js|ts|md|ya?ml|json|py|txt)(?![\p{L}\p{N}_])/giu,
      (m, offset, full) => keepRun(m, offset, full));
}

function fillers(words, ops, conj) {
  return words.filter(w => !conj.test(w) && !ops.test(w) && !data('orchestra.sensitiveOp', SENSITIVE_OP).test(w)).length;
}

// Is the text between a negator and the sensitive word still inside the negation's scope?
function inScope(gap, negator, ops, conj, forget) {
  if (forget.test(gap)) return false;
  const segments = gap.split(',');
  const wordsOf = segment => segment.split(/[^\p{L}\p{N}'_-]+/u).filter(Boolean);
  const limit = /^no$/i.test(negator) ? 1 : 2;
  for (let i = 0; i < segments.length; i++) {
    const words = wordsOf(segments[i]);
    const last = i === segments.length - 1;
    // A comma only continues the negation inside an enumeration of operations ("commit, push and deploy").
    if (!last && !words.some(w => ops.test(w) || data('orchestra.sensitiveOp', SENSITIVE_OP).test(w))) return false;
    if (fillers(words, ops, conj) > limit) return false;
  }
  return true;
}

// True when the task text would push, deploy, merge or release something and no negating/questioning context covers it.
export function needsApproval(text) {
  const source = global(data('orchestra.sensitiveOp', SENSITIVE_OP));
  const neutral = global(data('orchestra.sensitiveNeutral', SENSITIVE_NEUTRAL));
  const negation = global(data('orchestra.sensitiveNegation', SENSITIVE_NEGATION));
  const boundary = global(data('orchestra.sensitiveBoundary', SENSITIVE_BOUNDARY));
  const ops = data('orchestra.sensitiveOps', SENSITIVE_OPS);
  const conj = data('orchestra.sensitiveConj', SENSITIVE_CONJ);
  const forget = data('orchestra.sensitiveForget', SENSITIVE_FORGET);
  const body = withoutMentions(flat(text)).replace(neutral, ' ');
  for (const m of body.matchAll(source)) {
    const sentence = body.slice(0, m.index).split(/[.!?;\n…]/u).pop();
    const part = sentence.split(boundary).pop();
    const negators = [...part.matchAll(negation)];
    const last = negators.at(-1);
    if (!last) return true;
    if (!inScope(part.slice(last.index + last[0].length), last[0], ops, conj, forget)) return true;
  }
  return false;
}
