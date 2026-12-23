import { data } from '../i18n.mjs';
import { flat, maskedBody, negatedAt, SENTENCE_END } from './approval-filter.mjs';

// Structural detector of external actions in a brief: action + grammatical form + target + environment + modality.
// A word is a hit only when it is used as an instruction ("deploy to prod", "merge the PR"), not when it is a noun
// ("the deploy order"), a report ("was deployed"), a question, a negated or gated item, a local git operation or a
// quote. Production writes ("update the prod config") are hits; reads ("read the prod logs") are not.
// English rules are here; a locale adds its words under data('orchestra.intent') (merged, English stays active).
// See docs/specs/frictionless-approvals.md, section 3.

const EN = {
  lexicon: [
    { a: 'deploy', re: /^(?:deploy|redeploy)$/u, f: 'amb' },
    { a: 'deploy', re: /^(?:deployment|rollout)$/u, f: 'noun' },
    { a: 'deploy', re: /^ship$/u, f: 'amb' },
    { a: 'push', re: /^push$/u, f: 'amb' },
    { a: 'push', re: /^(?:force|ff|hard)-push$/u, f: 'verb' },
    { a: 'merge', re: /^merge$/u, f: 'amb' },
    { a: 'merge', re: /^squash$/u, f: 'amb', need: 'git' },
    { a: 'release', re: /^release$/u, f: 'amb' },
    { a: 'publish', re: /^publish$/u, f: 'amb' },
    { a: 'rollback', re: /^rollback$/u, f: 'amb', need: 'roll' },
    { a: 'rollback', re: /^revert$/u, f: 'amb', need: 'env' },
    { a: 'restart', re: /^(?:restart|recreate|reload)$/u, f: 'amb', need: 'service' },
    { a: 'restart', re: /^reboot$/u, f: 'amb', need: 'host' },
    // A telegraphic order "migration to prod, please" has no verb, but a migration aimed at production is a production write.
    { a: 'prod-write', re: /^migrations?$/u, f: 'amb', need: 'prod', strict: true },
  ],
  // Multi-word verbs, matched on the clause text.
  phrases: [
    { a: 'deploy', re: /\broll(?:\s+|-)out\b/giu, f: 'verb' },
    { a: 'deploy', re: /\bgo\s+live\b/giu, f: 'verb' },
    { a: 'rollback', re: /\broll\s+back\b/giu, f: 'verb', need: 'env' },
    // "feature-x -> main" in a plan is a merge into main.
    { a: 'merge', re: /(?<=[\w.-]\/[\w./-]*\s*)(?:→|->)\s*`?(?:origin\/)?(?:main|master)\b(?!\s*(?:→|->))/giu, f: 'verb' },
  ],
  cli: /\b(?:git\s+(?:push|merge)|gh\s+(?:pr\s+merge|release\s+create)|(?:npm|yarn|pnpm|cargo)\s+publish|twine\s+upload|docker\s+push|systemctl\s+(?:restart|stop|reload)|kubectl\s+(?:apply|delete|rollout)|terraform\s+apply|helm\s+(?:upgrade|install|rollback)|fly\s+deploy|vercel\s+(?:deploy|--prod)|railway\s+up|pm2\s+(?:restart|reload|deploy))\b/giu,
  cliAction: { push: 'push', merge: 'merge', pr: 'merge', release: 'release', publish: 'publish', upload: 'publish', restart: 'restart', stop: 'restart', reload: 'restart', apply: 'deploy', delete: 'prod-write', rollout: 'deploy', upgrade: 'deploy', install: 'deploy', rollback: 'rollback', deploy: 'deploy', '--prod': 'deploy', up: 'deploy' },
  sql: /\b(?:UPDATE\s+[\w."]+\s+SET|DELETE\s+FROM|INSERT\s+INTO|DROP\s+(?:TABLE|DATABASE|SCHEMA|INDEX)|TRUNCATE\s+(?:TABLE\s+)?[\w."]+|ALTER\s+TABLE)\b/giu,
  // Verbs that change something; with a production target in the clause they are a production write.
  write: /^(?:update|change|edit|modify|delete|drop|wipe|truncate|migrate|apply|alter|reset|overwrite|patch|hotfix|fix|configure|set|add|grant|give|credit|enable|disable|run|execute|remove|purge|write|insert|replace|restart|recreate|reboot|clean|clear|touch|redeploy)$/u,
  run: /^(?:run|execute)$/u,
  destroy: /^(?:delete|drop|wipe|purge|truncate|destroy|remove)$/u,
  infra: /^(?:containers?|volumes?|databases?|dbs?|tables?|buckets?|servers?|backups?|clusters?|instances?|vms?|droplets?|namespaces?|archives?)$/u,
  env: /^(?:prod|production|prd|autodeploy|auto-deploy)$/u,
  liveObject: /^(?:server|servers|site|database|db|environment|env|system|data|config|instance|cluster|bot)$/u,
  // "a copy of the prod DB", "the prod dump": data derived from production, not production itself.
  copy: /^(?:copy|copies|dump|dumps|backup|backups|snapshot|snapshots|replica|export|clone|sample)$/u,
  service: /^(?:services?|daemons?|bots?|containers?|systemd|systemctl|pm2|docker|dockerd|containerd|gateway|nginx|workers?|prod|production)$/u,
  host: /^(?:servers?|hosts?|machines?|vps|nodes?|prod|production)$/u,
  notService: /^(?:dev|local|test|tests|testing|mock|fake|sandbox)$/u,
  git: /^(?:origin|remote|upstream|main|master|github|gitlab|branch|branches|tags?|pr|mr|trunk|develop)$/u,
  envTarget: /^(?:prod|production|release|releases|deploy|deployment|server|servers|database|db|migration|migrations|main|master|origin|version)$/u,
  localWork: /(?<![\p{L}\p{N}])(?:locally|into (?:it|this branch|that branch|the new branch)|local branch|local commit|local changes|in (?:the|your|this) (?:worktree|working copy|branch)|into (?:your|the|this|a) (?:own |working |feature |new |local |topic )?branch)(?![\p{L}\p{N}])/iu,
  localCapable: /^(?:merge|rollback)$/u,
  readOnly: /(?<![\p{L}\p{N}])(?:read[- ]only|only read|select only|only select|no writes?|without writing)(?![\p{L}\p{N}])/iu,
  // An action list followed by "only after the owner's approval/button" or "I'll request it separately".
  gate: /^[^.;!?\n]{0,60}?(?:\s[—–-]\s*after\s+(?:the\s+)?(?:owner'?s?\s+)?(?:approval|confirmation|button)|\bonly\s+(?:after|with|by|on|upon|once|via|through)\b[^.;!?\n]{0,50}?(?:approv|confirm|button|consent|go-ahead)|\b(?:i|we)(?:'ll| will| shall)\s+(?:request|ask for|approve|arrange)\b[^.;!?\n]{0,30}?\bseparately\b)/iu,
  support: /^(?:do|run|start|trigger|perform|execute|cut|make|launch|initiate|kick|carry|proceed|finish|complete|handle|schedule|continue|resume|care)$/u,
  // A list after "if it is clean:" or "then:" is a list of steps to do.
  listHead: /^(?:if|once|when|then|afterwards)$/u,
  // Manner adjectives keep a telegraphic order an order: "quick full deploy to staging".
  adj: /^(?:quick|full|partial|safe|careful|manual|standard|normal|regular|atomic|final|urgent|staged|gradual|canary|incremental|emergency|\p{L}{3,}ly)$/u,
  fillers: /^(?:please|pls|plz|now|then|and|also|so|ok|okay|just|only|finally|immediately|kindly|simply|first|next|lastly|force|go|ahead|asap|quickly|safely|right|away|today|tonight|again|you|we|can|could|should|must|will|would|need|needs|have|has|to|let|us|yes|sure|afterwards|already|directly|straight|actually|still|do|it's|time|of|take|\p{L}{3,}ly)$/u,
  det: /^(?:the|a|an|this|that|these|those|our|your|my|its|their|his|her|any|each|every|some|no|last|next|previous|latest|failed|new|old|current|same|whole|entire|initial|second|staging|automatic|auto|nightly|daily|weekly|hot|big|small|of|for|after|before|during|since|until|per|about|on|in|from|with|without|by|via|into|at)$/u,
  subjectNext: /^(?:was|were|has|had|failed|fails|broke|breaks|crashed|works|worked|took|went|succeeded|passed|happened|completed|finished|started|stopped|ran|runs|logs?|pipelines?|plans?|scripts?|history|status|notes?|branch(?:es)?|order|windows?|steps?|process(?:es)?|jobs?|workflows?|config|targets?|buttons?|notifications?|conflicts?|requests?|queues?|keys?|dates?|times?|flows?|tags?|candidates?|checklists?|cadence|schedules?|stages?|freeze|train|cycles?|rights|access|permissions?|events?|hooks?|webhooks?|tokens?|url|urls|paths?|dirs?|folders?|commands?|tools?|errors?|failures?|results?|reports?|summary|details?|info|cards?|approvals?|strategy|policy|procedure|runbook|messages?|channels?|button|day|state|stats|metrics|count|counts|date|version|versions|commit|commits|rules?|docs?)$/u,
  permission: /^\s*(?:is|are)\s+(?:allowed|ok|okay|fine|approved|permitted|green-?lit|next|a go|not\s+(?:forbidden|prohibited|blocked|banned))\b/iu,
  // "push and deploy are not needed", "deploy is forbidden": the list is negated after it.
  postNegated: /^(?:\s*(?:,|\/|\+|&|\band\b|\bor\b|\bnor\b)\s*[\p{L}\p{N}-]+)*\s+(?:is|are)?\s*(?:not\s+(?:needed|required|allowed|to be done|part of)|forbidden|prohibited|out of scope|off[- ]limits|banned)\b/iu,
  infQuestion: /^(?:how|what|when|where|which|whether|why|ready|safe|able|okay|ok|if)$/u,
  lets: /^(?:let's|lets)$/u,
  condition: /^\s*(?:[-*•]\s*)?(?:if|when|in case)\b/iu,
  pronoun: /^(?:it|that|them|this)$/u,
  request: /(?<![\p{L}\p{N}])(?:can|could|would|will)\s+you\b/iu,
  gateHead: /(?<![\p{L}\p{N}])only\s+(?:after|with|by|on|upon|once|via)\b[^.;!?\n]{0,50}?(?:approv|confirm|button|consent|go-ahead)/iu,
  postNegatedLoose: /(?!)/u,
  now: /^(?:now|immediately|asap)$/u,
  toward: /^(?:to|on|onto|into)$/u,
  // The clause after "after"/"before" starts with that word's complement ("after the checks merge, push").
  complement: /^(?:after|before)$/iu,
  modal: /^(?:need|needs|must|should|have|has|please|time|wants?|asked)$/u,
  server: /^(?:prod|production|servers?|hosting|vps|cluster|cloud|store|testflight|github|main|master|origin|staging|testnet|mainnet)$/u,
  outside: /^(?:prod|production|servers?|hosting|store|github|channel|npm|pypi|public|internet|staging|stand)$/u,
  releaseObj: /^(?:release|releases|version|versions|update|v\d[\w.]*)$/u,
  audience: /^(?:everyone|users?|players?|subscribers?|customers?|clients?)$/u,
  conj: /^(?:and|or|plus|nor)$/u,
  // Where a deploy-type noun after a comma is an item of a list ("smoke, merge, backup") rather than an order.
  ruTargetNext: /(?!)/u,
  envPath: /(?<![\w.~-])\/(?:opt|srv|etc|var\/www)\/[^\s`'"]*/gu,
  quote: /(?:«([^«»\n]{1,80})»|“([^“”\n]{1,80})”|"([^"\n]{1,80})")/gu,
  speech: /(?<![\p{L}\p{N}])(?:said|says|asked|wants|wrote|told|requested|insists)\s*:?\s*$/iu,
  clause: /(?<![\p{L}\p{N}'])(?:but|however|except|then|after|afterwards|otherwise|or else)(?![\p{L}\p{N}'])|\s[—–-]\s|:|\(|\)|(?:^|\s)\d{1,2}[.)](?=\s)/giu,
};

const WORD = /[\p{L}\p{N}_]+(?:['’][\p{L}]+)?(?:-[\p{L}\p{N}_]+)*/gu;
const FILE_REL = /(?<![\p{L}\p{N}_/])(?:[\w.~-]+\/)+[\w.-]*\.[a-z0-9]{1,5}(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_/])[\w-]+\.(?:sh|mjs|cjs|js|ts|md|ya?ml|json|py|txt)(?![\p{L}\p{N}_])/giu;
// Same defaults as approval-filter.mjs: a named branch/worktree after "in"/"from" is a name, not a target.
const ARTIFACT = /(?<![\p{L}\p{N}_-])(?:branch|worktree|project|repo|repository|directory|folder|file|path|module)\s+(?:named\s+)?`?[\w.]+(?:[-_/][\w.-]+)+`?(?![\p{L}\p{N}_-])/giu;
const REFERENCE = /\b(?:in|from|under|inside|read|review|inspect|check|describe)\s+(?:(?:the|this|that)\s+)?$/iu;
const either = (a, b) => b ? new RegExp(`(?:${a.source})|(?:${b.source})`, [...new Set((a.flags + b.flags).split(''))].join('')) : a;

function rules() {
  const extra = data('orchestra.intent', null) || {};
  const out = { ...EN };
  for (const [key, value] of Object.entries(extra)) {
    if (Array.isArray(value)) out[key] = [...(EN[key] || []), ...value];
    else if (value instanceof RegExp && !(EN[key] instanceof RegExp)) out[key] = value;
    else if (value instanceof RegExp && EN[key] instanceof RegExp) out[key] = EN[key].source === '(?!)' ? value : either(EN[key], value);
    else if (value && typeof value === 'object') out[key] = { ...(EN[key] || {}), ...value };
  }
  return out;
}

const test = (re, value) => { re.lastIndex = 0; return re.test(value); };
const tokens = (text, offset) => [...text.matchAll(WORD)].map(m => ({ w: m[0].toLowerCase(), at: offset + m.index, end: offset + m.index + m[0].length, raw: m[0] }));
const parts = w => [w, ...w.split(/[-_]/u)];

// Sentences with their start offsets.
function sentences(body) {
  const out = [];
  let start = 0;
  const end = new RegExp(SENTENCE_END.source, 'gu');
  for (const m of body.matchAll(end)) {
    out.push({ text: body.slice(start, m.index + m[0].length), at: start });
    start = m.index + m[0].length;
  }
  if (start < body.length) out.push({ text: body.slice(start), at: start });
  return out;
}

// Clauses of one sentence: { text, at, sep } where sep is the boundary that opened it (':' for a list head).
function clauses(sentence, R) {
  const out = [];
  let start = 0, sep = '';
  const re = new RegExp(R.clause.source, R.clause.flags.includes('g') ? R.clause.flags : R.clause.flags + 'g');
  for (const m of sentence.text.matchAll(re)) {
    out.push({ text: sentence.text.slice(start, m.index), at: sentence.at + start, sep });
    start = m.index + m[0].length;
    sep = m[0].trim();
  }
  out.push({ text: sentence.text.slice(start), at: sentence.at + start, sep });
  return out;
}

function mentions(clause, words, R) {
  const found = [];
  const indexAt = at => { const i = words.findIndex(w => w.end > at); return i < 0 ? words.length - 1 : i; };
  for (const m of clause.text.matchAll(new RegExp(R.cli.source, R.cli.flags))) {
    const key = m[0].toLowerCase().split(/\s+/u).at(-1);
    found.push({ a: R.cliAction[key] || 'deploy', f: 'cli', i: indexAt(clause.at + m.index), at: clause.at + m.index });
  }
  for (const p of R.phrases) for (const m of clause.text.matchAll(new RegExp(p.re.source, p.re.flags.includes('g') ? p.re.flags : p.re.flags + 'g'))) {
    found.push({ ...p, i: indexAt(clause.at + m.index), at: clause.at + m.index });
  }
  words.forEach((w, i) => {
    if (found.some(x => x.i === i)) return;
    const entry = R.lexicon.find(e => test(e.re, w.w));
    if (entry) found.push({ ...entry, i, at: w.at });
    // "run the deploy-script": a compound name is a mention, except right after a run/support verb.
    else if (w.w.includes('-') && i > 0 && test(R.support, words[i - 1].w)) {
      const part = R.lexicon.find(e => w.w.split('-').some(p => test(e.re, p)));
      if (part) found.push({ a: part.a, f: 'verb', i, at: w.at });
    }
  });
  return found.sort((x, y) => x.i - y.i);
}

function needMet(need, words, R) {
  if (!need) return true;
  const has = re => words.some(w => parts(w.w).some(p => test(re, p)));
  if (need === 'host') return has(R.host) || needMet('service', words, R);
  if (need === 'service') return words.some((w, i) => parts(w.w).some(p => test(R.service, p)) && !(i > 0 && test(R.notService, words[i - 1].w)));
  if (need === 'env') return has(R.envTarget);
  if (need === 'prod') return has(R.env);
  // "do a rollback": the word itself is unambiguous, so an explicit run/do verb stands in for a named target.
  if (need === 'roll') return has(R.envTarget) || words.some(w => test(R.support, w.w));
  if (need === 'git') return has(R.git) || words.some(w => /^[0-9a-f]{7,40}$/u.test(w.w));
  return R[need] ? has(R[need]) : true;
}

// Is the mention used as an instruction in this clause?
function isDirective(m, words, clause, ctx, R) {
  const { f, i } = m;
  if (f === 'cli' || f === 'verb') return true;
  const prev = words[i - 1]?.w, prev2 = words[i - 2]?.w, next = words[i + 1];
  const sepBefore = i > 0 ? ctx.body.slice(words[i - 1].end, words[i].at) : ctx.body.slice(clause.at, words[i].at);
  const sepAfter = next ? ctx.body.slice(words[i].end, next.at) : '';
  const letsBefore = words.slice(Math.max(0, i - 2), i).some(w => test(R.lets, w.w));
  if (f === '1pl') return letsBefore;
  // An infinitive is an order at the clause start or after a modal ("need to deploy" style), not after a noun
  // ("requests to deploy") or a question word ("what has to be deployed").
  if (f === 'inf') {
    if (words.slice(Math.max(0, i - 3), i).some(w => test(R.infQuestion, w.w))) return false;
    if (words.slice(Math.max(0, i - 2), i).some(w => test(R.modal, w.w))) return true;
    return words.slice(0, i).every(w => test(R.fillers, w.w) || ctx.negator(w.w));
  }
  const supportAt = () => {
    for (let k = i - 1, seen = 0; k >= 0 && seen < 4; k--) {
      const w = words[k].w;
      if (test(R.support, w)) return k;
      if (!test(R.det, w)) seen++;
    }
    return -1;
  };
  const support = supportAt();
  if (support >= 0) { m.supportAt = words[support].at; return true; }
  // A noun that is an order only in telegraphic form: nothing but fillers before it and after its production target
  // ("migration to prod, please"), never a report, a question or a review request ("migration to prod went fine").
  if (m.strict) {
    const lead = w => test(R.fillers, w) || test(R.modal, w) || test(R.det, w) || test(R.adj, w) || ctx.negator(w);
    // After the target only fillers: "det" and "adj" would let a past-tense word such as "last" through.
    const trail = w => test(R.fillers, w) || test(R.modal, w) || test(R.now, w) || test(R.toward, w);
    return words.slice(0, i).every(w => lead(w.w)) && words.slice(i + 1).every(w => trail(w.w) || parts(w.w).some(p => test(R.env, p)));
  }
  if (f === 'noun') {
    if (next && !/[,;:]/u.test(sepAfter) && test(R.support, next.w)) { m.supportAt = next.at; return true; }
    return ctx.inherit;
  }
  // Ambiguous base form / nominative noun.
  if (ctx.inherit) return true;
  const tail = ctx.body.slice(words[i].end, words[i].end + 60);
  if (test(R.permission, tail)) return true;
  if (prev && test(R.det, prev)) return false;
  if (next && test(R.subjectNext, next.w) && !/[,;:]/u.test(sepAfter)) return false;
  // "restart agy-gateway is approved": a name between the noun and its predicate.
  if (m.native && next && /[-\d]|^[a-z]/u.test(next.w) && words[i + 2] && test(R.subjectNext, words[i + 2].w) && !/[,;:]/u.test(sepAfter)) return false;
  if (prev === 'to') return !(prev2 && test(R.infQuestion, prev2));
  if (next && test(R.ruTargetNext, next.w)) return true;
  // "deploy X to prod now": a production target or "now" shortly after.
  if (m.native && words.slice(i + 1, i + 5).some((w, k, list) => test(R.now, w.w) || (k > 0 && test(R.toward, list[k - 1].w) && parts(w.w).some(p => test(R.env, p))))) return true;
  const first = test(R.complement, clause.sep) ? 1 : 0;
  if (/^[\s([{-]*$/u.test(sepBefore) || i === first) {
    if (words.slice(first, i).every(w => test(R.fillers, w.w) || test(R.adj, w.w) || ctx.negator(w.w))) return true;
  }
  // English: after a comma, "so ship it" / "then push" starts a new order.
  if (!m.native) {
    let k = i - 1;
    while (k > 0 && !/,/u.test(ctx.body.slice(words[k - 1].end, words[k].at))) k--;
    if (k > 0 && k < i && words.slice(k, i).every(w => test(R.fillers, w.w))) return true;
  }
  const listed = /[,/+&]/u.test(sepBefore) || (prev && test(R.conj, prev));
  if (listed) {
    const before = ctx.prior.findLast(x => x.i < i && x.i >= i - 2);
    if (before) return before.directive;
    const inList = /^[\s]*[,);]/u.test(sepAfter) || /\)/u.test(sepAfter) || (next && test(R.conj, next.w));
    return !ctx.ruOnly(m) && !inList;
  }
  return false;
}

function quoteMask(text, R) {
  const run = data('orchestra.sensitiveRun', /(?!)/u);
  return text.replace(R.quote, (m, a, b, c, offset, full) => {
    const inner = a ?? b ?? c ?? '';
    const before = full.slice(Math.max(0, offset - 40), offset);
    // Relayed orders and commands keep their words: "the owner said: "merge and deploy"".
    if (inner.trim().split(/\s+/u).length > 3 || test(R.cli, inner) || test(R.speech, before) || test(run, before)) return ` ${inner} `;
    return ' ';
  });
}

function writeHits(text, R, hits) {
  // Relative repo paths are files, not environments; absolute system paths are production locations.
  const artifact = data('orchestra.sensitiveArtifact', ARTIFACT);
  const reference = data('orchestra.sensitiveReference', REFERENCE);
  const body = quoteMask(flat(text).replace(R.envPath, ' prod '), R).replace(FILE_REL, ' ')
    .replace(new RegExp(artifact.source, artifact.flags.includes('g') ? artifact.flags : artifact.flags + 'g'), (m, offset, full) => test(reference, full.slice(0, offset)) ? ' ' : m);
  for (const sentence of sentences(body)) {
    for (const m of sentence.text.matchAll(new RegExp(R.sql.source, R.sql.flags))) {
      const at = sentence.at + m.index;
      const env = tokens(sentence.text, sentence.at).some(w => parts(w.w).some(p => test(R.env, p)));
      const run = /(?:^|\s)(?:run|execute|apply)\s*`?\s*$/iu.test(body.slice(Math.max(0, at - 20), at));
      if ((env || run) && !negatedAt(body, at)) hits.push({ action: 'prod-write', at });
    }
    const pieces = clauses(sentence, { ...R, clause: new RegExp(R.clause.source.replace('|\\(|\\)', ''), R.clause.flags) });
    for (const piece of pieces) {
      const words = tokens(piece.text, piece.at);
      words.forEach((w, i) => {
        if (!test(R.write, w.w)) return;
        if (words.slice(Math.max(0, i - 3), i).some(x => test(R.infQuestion, x.w))) return;
        const envAt = (k) => (parts(words[k].w).some(p => test(R.env, p)) || (words[k].w === 'live' && words[k + 1] && test(R.liveObject, words[k + 1].w))) &&
          !words.slice(Math.max(0, k - 3), k + 2).some((x, j) => (j !== Math.min(3, k)) && parts(x.w).some(p => test(R.copy, p)));
        let target = false;
        // The target follows within eight words (numbers such as IDs in a list do not count).
        for (let k = i + 1, seen = 0; k < words.length && seen < 8; k++) {
          if (envAt(k)) { target = true; break; }
          if (!/^\d+$/u.test(words[k].w)) seen++;
        }
        for (let k = Math.max(0, i - 3); k < i && !target; k++) if (envAt(k)) target = true;
        const destroy = test(R.destroy, w.w) && words.slice(i + 1, i + 5).some(x => parts(x.w).some(p => test(R.infra, p))) &&
          !test(R.localWork, piece.text) && !words.some(x => test(R.notService, x.w));
        if (!target && !destroy) return;
        if (test(R.run, w.w) && test(R.readOnly, piece.text)) return;
        if (negatedAt(body, w.at)) return;
        hits.push({ action: destroy && !target ? 'destroy' : 'prod-write', at: w.at });
      });
    }
  }
}

export function analyzeApproval(text) {
  const R = rules();
  const hits = [];
  const negatorWord = data('orchestra.intentNegatorWord', /^(?:not|don't|dont|never|no|do)$/u);
  const ruOnly = m => Boolean(m.native);
  const body = quoteMask(maskedBody(String(text ?? '').replace(R.envPath, ' prod ')), R);
  for (const sentence of sentences(body)) {
    // A question is not an order, unless it is a polite request ("can you deploy it?").
    const question = /\?\s*$/u.test(sentence.text) && !test(R.request, sentence.text);
    // "If you need to restart the bot, ...": the condition part up to the first comma is not an order.
    const condition = test(R.condition, sentence.text) ? sentence.at + Math.max(0, sentence.text.indexOf(',')) : -1;
    let headSupport = false, inherit = false, headGate = false, mentioned = null;
    for (const clause of clauses(sentence, R)) {
      const words = tokens(clause.text, clause.at);
      // A list after "do the following:" inherits its head's instruction ("do items 2-4: backup, migration, rollout");
      // a list after "only with the owner's button:" inherits the gate.
      if (clause.sep === ':') { inherit = headSupport; if (headGate) inherit = false; }
      const gated = clause.sep === ':' ? headGate : false;
      const prior = [];
      const ctx = { body, inherit, prior, ruOnly, negator: w => test(negatorWord, w) };
      for (const m of mentions(clause, words, R)) {
        const directive = isDirective(m, words, clause, ctx, R) && needMet(m.need, words, R);
        prior.push({ i: m.i, directive });
        mentioned ||= m.a;
        if (!directive || gated) continue;
        if (m.at < condition && m.f !== 'cli' && m.f !== 'verb') continue;
        const after = body.slice(words[m.i]?.end ?? m.at, sentence.at + sentence.text.length);
        if (negatedAt(body, m.at) || (m.supportAt != null && negatedAt(body, m.supportAt))) continue;
        if (test(R.postNegated, after) || test(R.gate, after)) continue;
        if ((m.f === 'amb' || m.f === 'noun') && test(R.postNegatedLoose, after)) continue;
        if (question && (m.f === 'amb' || m.f === 'noun')) continue;
        if (test(R.localCapable, m.a) && test(R.localWork, sentence.text)) continue;
        hits.push({ action: m.a, at: m.at });
      }
      // "restart X is approved - do it as the last command": an order by pronoun to an action named before.
      if (mentioned && !hits.some(h => h.at >= sentence.at)) {
        words.forEach((w, i) => {
          if (test(R.support, w.w) && words[i + 1] && test(R.pronoun, words[i + 1].w) && !negatedAt(body, w.at) && w.at > condition) hits.push({ action: mentioned, at: w.at });
        });
      }
      headSupport = words.some(w => (test(R.support, w.w) || test(R.listHead, w.w)) && !negatedAt(body, w.at));
      headGate = test(R.gateHead, clause.text);
    }
  }
  writeHits(text, R, hits);
  hits.sort((a, b) => a.at - b.at);
  return { sensitive: hits.length > 0, hits: hits.map(h => ({ action: h.action })) };
}

export const needsApproval = text => analyzeApproval(text).sensitive;
// The action class only: the exact phrase is not returned, so a leader cannot probe the rules phrase by phrase.
export const explainApproval = text => analyzeApproval(text).hits[0]?.action || null;
