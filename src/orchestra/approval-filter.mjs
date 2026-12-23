import { data } from '../i18n.mjs';

// Server-side router for leader send/delegate: does the task text ask to push, deploy, merge, release, publish,
// restart a service or write to production? It routes to the owner's approval card; it is not the only boundary
// (workers verify approvals with orchestra_approval). The decision is structural, see intent.mjs and
// docs/specs/frictionless-approvals.md; this file keeps the shared masking and negation rules.
// Language data (words) lives in locale catalogs under `orchestra.sensitive*`; the English defaults are here.
const SENSITIVE_OP = /\b(?:push|merge|deploy(?:ment)?|release|publish|production|prod|rollback|roll back)\b/iu;
// Nouns and compounds that are not an action: release notes, "production-ready", "publish-docs", "release branch".
const SENSITIVE_NEUTRAL = /\brelease[- ]notes?\b|\bchangelog\b|\brelease[- ](?:branch(?:es)?|candidate|checklist)\b|\b(?:production|prod)[- ](?:ready|like|grade)\b|\b(?:push|merge|deploy(?:ment)?|release|publish|production|prod|rollback)[-_](?:docs?|notes?|branch(?:es)?|scripts?|config|checklist|logs?|dirs?|folders?|names?|tags?|env|urls?|hosts?|files?|tests?)\b/giu;
// A negating or questioning word. Its scope runs to the end of the sentence or to a contrast word.
const SENSITIVE_NEGATION = /(?<![\p{L}\p{N}'])(?:do not|don't|dont|never|not|no need to|no|without|can't|cannot|won't|whether|can we|should we|may we|is it (?:safe|ok|okay) to|check if)(?![\p{L}\p{N}'])/giu;
// Contrast/sequence words that end the negation's scope: "don't push, but deploy".
const SENSITIVE_BOUNDARY = /(?<![\p{L}\p{N}'])(?:but|however|except|then|after|afterwards|otherwise|or else)(?![\p{L}\p{N}'])/giu;
// Words that cancel a negation ("don't forget to deploy", "not only deploy").
const SENSITIVE_FORGET = /forget|miss|^\s*(?:only|just)\b/iu;
// Operation words that may form an enumeration under one negation: "do not commit, push and deploy".
const SENSITIVE_OPS = /(?:commit|push|pull|merge|deploy|release|publish|rebase|tag|build|test|upload|ship|rollback|restart|delete|migrat|fetch|clone)\p{L}*/iu;
const SENSITIVE_CONJ = /^(?:and|or|nor|either|neither|and\/or)$/iu;
export const flat = text => String(text).normalize('NFKC').replace(/\p{Cf}/gu, '').replace(/[‘’]/gu, "'");
const global = re => new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g');
export const SENTENCE_END = /[.!?;\n…]|&&|\|\|/u;
const NO_MATCH = /(?!)/gu;
// Words before a script/path that make it a command to run, not a mention.
const RUN_BEFORE = /(?<![\p{L}\p{N}])(?:run|exec|execute|bash|sh|node|start|launch|call)\s+(?:(?:the|this|that)\s+)?(?:(?:script|file)\s+)?$/iu;
const REFERENCE_BEFORE = /\b(?:in|from|under|inside|read|review|inspect|check|describe)\s+(?:(?:the|this|that)\s+)?$/iu;
const FILE = /(?<![\p{L}\p{N}_])(?:[\w.~-]*\/)+[\w.-]*\.[a-z0-9]{1,5}(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_])[\w-]+\.(?:sh|mjs|cjs|js|ts|md|ya?ml|json|py|txt)(?![\p{L}\p{N}_])/giu;
const COMMAND_BEFORE = /(?:^|[;\n]|&&|\|\|)\s*(?:[-*]\s+)?$/u;
const EXAMPLE_BEFORE = /\b(?:explain|describe|document|quote|show)\s+(?:(?:the|this|an?)\s+)?(?:example\s+)?(?:command|syntax)\s*:?\s*$/iu;
const RUN_AFTER = /^\s*[,.;]?\s*(?:and\s+)?(?:then\s+)?(?:run|execute|apply|trigger|carry out)\s+(?:it|that|the (?:command|plan|pipeline|workflow))\b/iu;
// Mask only the descriptive phrase, not the rest of the clause (which may ask to execute it).
const DESCRIPTION = /\b(?:review|read|inspect|summarize|explain|describe|document|audit|analyze|analyse|check|diagnose|investigate|draft)\s+(?:(?:a|an|the|our)\s+)?(?:(?:last|latest|existing|current|previous|proposed)\s+)?(?:(?:deployment|deploy|merge|release|publish|push|rollback|prod(?:uction)?)\s+(?:plan|strategy|procedure|polic(?:y|ies)|pipeline|workflow|history|status|process|logs?|errors?|checklist|runbook|failures?)|(?:logs?|errors?|status|incident|history|failure)\s+(?:for|from|of|in|on)\s+(?:the\s+)?(?:last\s+|latest\s+)?(?:deployment|deploy|merge|release|push|rollback|prod(?:uction)?))\b|\b(?:no changes|(?:do not|don't|never)\s+(?:make (?:any )?changes|change anything))\s+(?:in|on|to)\s+(?:the\s+)?(?:prod|production)\b/giu;
const NAMED_ARTIFACT = /(?<![\p{L}\p{N}_-])(?:branch|worktree|project|repo|repository|directory|folder|file|path|module)\s+(?:named\s+)?`?[\w.]+(?:[-_/][\w.-]+)+`?(?![\p{L}\p{N}_-])/giu;
const POST_NEGATED = /(?:^|(?<=[.!?;\n…]))[ \t]*(?:[-*]\s+)?(?:push|merge|deploy(?:ment)?|release|publish|rollback|roll back)(?:\s*[,/]\s*(?:and\s+|or\s+)?(?:push|merge|deploy(?:ment)?|release|publish|rollback|roll back)|\s+(?:and|or)\s+(?:push|merge|deploy(?:ment)?|release|publish|rollback|roll back))*\s+(?:is|are)\s+(?:forbidden|prohibited|out of scope|off limits)(?=$|\s*[,;.!?\n…])/giu;

export function sensitiveOperation(text) {
  return data('orchestra.sensitiveOp', SENSITIVE_OP).test(flat(text));
}

export function withoutMentions(body, source) {
  // Keep the operation names in an executed path, not its punctuation or directory depth.
  // Dots in ./ops/deploy.sh are not sentence boundaries for the preceding negation.
  const commandFile = file => (file.replace(/[-_.]/gu, '/').match(source) || []).join(' / ') || ' script ';
  const run = data('orchestra.sensitiveRun', RUN_BEFORE);
  const example = data('orchestra.sensitiveExample', EXAMPLE_BEFORE);
  const reference = data('orchestra.sensitiveReference', REFERENCE_BEFORE);
  const runAfter = data('orchestra.sensitiveRunAfter', RUN_AFTER);
  // A described plan that is then executed ("inspect the pipeline; then trigger it") becomes a run of it.
  const keepIfRun = (m, offset, full) => runAfter.test(full.slice(offset + m.length)) ? ` run ${m} ` : ' ';
  const mentionedFile = (file, before) => run.test(before) || (/\.sh$/iu.test(file) && COMMAND_BEFORE.test(before))
    ? commandFile(file) : ' ';
  return body
    .replace(data('orchestra.sensitiveArtifact', NAMED_ARTIFACT), (m, offset, full) => reference.test(full.slice(0, offset)) ? ' ' : m)
    .replace(/`+([^`\n]+)`+/gu, (m, inner, offset, full) => {
      const before = full.slice(0, offset);
      if (example.test(before) && !run.test(before) && !runAfter.test(full.slice(offset + m.length))) return ' ';
      if (!/\s/u.test(inner) && inner.replace(FILE, '') === '') return mentionedFile(inner, before);
      // A command formatted as code is still a command unless explicitly cited as syntax.
      return inner.replace(FILE, commandFile);
    })
    .replace(FILE, (m, offset, full) => mentionedFile(m, full.slice(0, offset)))
    .replace(DESCRIPTION, keepIfRun)
    .replace(data('orchestra.sensitiveDescription', NO_MATCH), keepIfRun)
    .replace(POST_NEGATED, ' ')
    .replace(data('orchestra.sensitivePostNegated', NO_MATCH), ' ');
}

function fillers(words, ops, conj) {
  return words.filter(w => !/^(?:a|an|the)$/iu.test(w) && !conj.test(w) && !ops.test(w) && !data('orchestra.sensitiveOp', SENSITIVE_OP).test(w)).length;
}

// Is the text between a negator and the sensitive word still inside the negation's scope?
export function inScope(gap, negator, ops, conj, forget) {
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

// The negation rules of the old filter, bound to one position: is the word at `index` of `body` negated?
export function negatedAt(body, index) {
  const negation = global(data('orchestra.sensitiveNegation', SENSITIVE_NEGATION));
  const boundary = global(data('orchestra.sensitiveBoundary', SENSITIVE_BOUNDARY));
  const ops = data('orchestra.sensitiveOps', SENSITIVE_OPS);
  const conj = data('orchestra.sensitiveConj', SENSITIVE_CONJ);
  const forget = data('orchestra.sensitiveForget', SENSITIVE_FORGET);
  const sentence = body.slice(0, index).split(SENTENCE_END).pop();
  const part = sentence.split(boundary).pop();
  const last = [...part.matchAll(negation)].at(-1);
  return Boolean(last) && inScope(part.slice(last.index + last[0].length), last[0], ops, conj, forget);
}

export function maskedBody(text) {
  const source = global(data('orchestra.sensitiveOp', SENSITIVE_OP));
  const neutral = global(data('orchestra.sensitiveNeutral', SENSITIVE_NEUTRAL));
  return withoutMentions(flat(text), source).replace(neutral, ' ');
}

export { needsApproval, analyzeApproval, explainApproval } from './intent.mjs';
