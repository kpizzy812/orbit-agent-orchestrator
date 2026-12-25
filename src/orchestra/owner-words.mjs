// What the owner himself said, and what it allows. Pure functions, no state.
//
// Word authority comes only from text the bot records at its own inbound boundary (a typed message, a caption, the
// transcript of the owner's voice note, his turn in a call), never from the prompt the model reads: the prompt also
// carries forwarded messages, files, reports of workers and web pages. The model decides what the owner meant; these
// rules only refuse to act when the owner's own text holds nothing of the kind. Every doubtful case is a refusal: the
// orchestrator then asks again, and the buttons stay.
//
// English patterns live here, other languages in the locale catalogs under data() keys words.*. Every shipped locale is
// checked whatever the interface language is.
import { LOCALES, data } from '../i18n.mjs';
import { nextTime } from './night.mjs';

// Typed text longer than this is not read for consent: a long message may carry a pasted page.
export const TYPED_LIMIT = 700;
// Telegram cuts a longer message into parts; what follows such a part is its tail, not a new word.
const SPLIT_AT = 3500;
const HOUR = 3_600_000;
export const TRUST_MAX_MS = 72 * HOUR;

const L = '(?<![\\p{L}\\p{N}_])', R = '(?![\\p{L}\\p{N}_])';
const word = body => new RegExp(`${L}(?:${body})${R}`, 'iu');
const lead = body => new RegExp(`^(?:${body})${R}`, 'iu');

const EN = {
  // Words that may stand before the first meaningful word of a clause.
  filler: lead('so|well|and|then|now|please|also|alright|fine|just|hey|orbit'),
  // Short agreement: counts only when its sentence carries little else.
  weak: lead("yes|yep|yeah|yup|ok|okay|sure|go|agreed|lgtm|do it|go ahead|let'?s go"),
  // Explicit confirmation: counts wherever it stands.
  strong: word("i confirm|confirm(?:ed|ing)?|approved?|i approve|go ahead|ship it|do it|proceed|green light"),
  // Words that can only answer a request for approval, unlike "do it", which answers whatever was asked.
  explicit: word("i confirm|i approve|confirmed|approved|(?:confirm|approve) (?:it|this|that|them|all|both|(?:the |this )?(?:request|approval))"),
  // An order to carry an operation out, in a form that cannot be a noun.
  command: null,
  // Forms that are also nouns ("check the deploy"): an order only at the start of a clause.
  commandLead: lead('deploy|push|merge|release|publish|restart|reboot|ship|roll ?out|roll ?back|delete|remove|drop|send|run it|launch'),
  operation: word('deploy\\w*|push\\w*|merg\\w*|releas\\w*|publish\\w*|restart\\w*|ship\\w*|roll\\w*|delet\\w*|remov\\w*|send\\w*|confirm\\w*|approv\\w*|proceed|do it'),
  negation: word("don'?t|do not|not|never|no|nope|without|cannot|can'?t|won'?t|shouldn'?t"),
  wait: word("wait|hold on|hold off|stop|not yet|later|tomorrow|after i"),
  // "cancel it": agreement in the same sentence is about the cancelling.
  reject: word('cancel\\w*|reject\\w*|decline|revoke|withdraw|discard|drop it'),
  condition: word('if|when|once|unless|maybe|perhaps|in case|should i|should we|shall we|what if|whether'),
  // "all"/"both": only next to a confirming word, or on its own.
  all: word('all|both|everything|all of (?:them|it)'),
  stop: word("stop deciding|don'?t decide (?:anymore|any more|for me)|no more deciding|i'?ll decide|revoke (?:the )?(?:trust|delegation)|close (?:the )?delegation|cancel (?:the )?delegation"),
  stopBare: lead("(?:ok |okay |that'?s |alright )?(?:enough|stop|that'?s all)"),
  delegate: word("you decide|decide (?:everything |it |them |all )?(?:yourself|on your own|for me)|(?:approve|confirm) (?:everything|them|it all|all|requests)? ?(?:yourself|on your own|for me)|self-approve|you(?:'re| are) in charge"),
  delegateContext: word('confirm\\w*|approv\\w*|requests?|everything|all'),
  untilRevoked: word('until (?:i say|i tell you|i cancel|i stop you|further notice|revoked|told otherwise)(?: so| stop| otherwise)?'),
  night: word('tonight|overnight|for the night|at night|(?:until|till) (?:the )?morning'),
  today: word('today|for the day'),
  pm: /^pm$/iu,
  ofNight: null,
  until: new RegExp(`${L}(?:until|till)\\s+(\\d{1,2})(?::(\\d{2}))?\\s*(am|pm)?${R}`, 'iu'),
  hours: new RegExp(`${L}for\\s+(?:the next\\s+)?(\\d{1,2}|an?)\\s*(?:hours?|h)${R}`, 'iu'),
  // What is left out: the list after "except", the words after "without", a clause that says to leave something alone.
  except: word('except|excluding|apart from'),
  without: word('without|but not|not for|not on'),
  leaveOut: word("don'?t touch|leave out|skip"),
  but: word('but'),
  and: word('and'),
  // Words of an excluded list that are never decided in passing anyway.
  classForbidden: word('money|funds|payments?|delet\\w*|access|secrets?|publications?|posts?|mainnet'),
  // "only <project>" and the like: a project is meant, so one has to be recognized.
  only: word('only for|only on'),
  classRelease: word('releas\\w*|deploy\\w*|publish\\w*|push\\w*|merg\\w*'),
  classRestart: word('restart\\w*|reboot\\w*'),
  classEconomy: word('econom\\w*|balance\\w*|prices?'),
};
export const WORD_KEYS = Object.freeze(Object.keys(EN));

function patterns(key) {
  const out = EN[key] ? [EN[key]] : [];
  for (const lang of LOCALES) {
    if (lang === 'en') continue;
    const value = data(`words.${key}`, null, { ORBIT_LANG: lang });
    if (value instanceof RegExp) out.push(value);
  }
  return out;
}
const has = (key, text) => patterns(key).some(re => re.test(text));
const matchOf = (key, text) => { for (const re of patterns(key)) { const m = re.exec(text); if (m) return m; } return null; };
const strip = (key, text) => patterns(key).reduce((out, re) => out.replace(new RegExp(re.source, 'giu'), ' '), text);

export const normal = text => String(text ?? '').normalize('NFKC').replace(/\p{Cf}/gu, '').replace(/[‘’ʼ]/gu, "'")
  .toLowerCase().replace(/\u0451/g, '\u0435'); // one spelling of the Russian "yo"

// Somebody else's words inside the owner's own message: quote and code blocks by their Telegram entities.
export function ownText(message) {
  const source = typeof message?.text === 'string' ? message.text : typeof message?.caption === 'string' ? message.caption : '';
  const entities = (typeof message?.text === 'string' ? message.entities : message?.caption_entities) || [];
  const cuts = entities.filter(e => ['blockquote', 'expandable_blockquote', 'pre', 'code'].includes(e?.type) && e.length > 0)
    .sort((a, b) => b.offset - a.offset);
  let text = source;
  for (const e of cuts) text = `${text.slice(0, e.offset)} ${text.slice(e.offset + e.length)}`;
  return text.trim();
}
// Quoted and code spans typed by hand.
const unquoted = text => text.replace(/```[\s\S]*?(?:```|$)/gu, ' ').replace(/`[^`\n]*`/gu, ' ')
  .replace(/\u00ab[^\u00bb]*\u00bb|\u201c[^\u201d]*\u201d|\u201e[^\u201c]*\u201c|"[^"\n]*"/gu, ' ')
  .split('\n').filter(line => !/^\s*[>|]/u.test(line)).join('\n');

// A record of what the owner said, made by the bot only.
// replyTo, replyText: the message of the bot he answered, if he did.
export function ownerWord(id, text, via = 'text', { at = Date.now(), replyTo = null, replyText = '' } = {}) {
  const clean = typeof text === 'string' ? text.trim() : '';
  if (!clean) return null;
  return { id: Number.isSafeInteger(id) ? id : null, at, text: clean.slice(0, 4000), via, ...(replyTo ? { replyTo } : {}),
    ...(replyTo && replyText ? { replyText: String(replyText).slice(0, 2000) } : {}),
    ...(clean.length > 4000 ? { cut: true } : {}), size: clean.length };
}
// Words that may be read at all: a voice note; typed ones short enough (the chat field of a call takes pasted text
// too), and nothing after a part Telegram cut off.
export function readable(words) {
  const out = [];
  let split = false;
  for (const w of Array.isArray(words) ? words : []) {
    if (!w || typeof w.text !== 'string') continue;
    if (w.via === 'voice') { out.push(w); continue; }
    const size = w.size || w.text.length;
    if (size >= SPLIT_AT) split = true;
    if (!split && size <= TYPED_LIMIT) out.push(w);
  }
  return out;
}

const sentences = text => text.match(/[^.!?…\n]+[.!?…]*/gu)?.map(x => x.trim()).filter(Boolean) || [];
const clausesOf = sentence => sentence.split(/[,;:()]|\s[\u2014\u2013-]\s/u).map(x => x.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')).filter(Boolean);
function withoutFillers(clause) {
  let text = clause;
  for (let i = 0; i < 4; i++) {
    const m = matchOf('filler', text);
    if (!m || m.index !== 0 || !m[0]) break;
    text = text.slice(m[0].length).replace(/^[^\p{L}\p{N}]+/u, '');
  }
  return text;
}
const countWords = text => (text.match(/[\p{L}\p{N}]+/gu) || []).length;
const BARE_EXTRA = 2;

// The list after "except", up to a turn of the sentence: { head, tail }.
function exceptSplit(sentence) {
  const m = matchOf('except', sentence);
  if (!m) return { head: sentence, tail: '' };
  const after = sentence.slice(m.index + m[0].length), turn = matchOf('but', after);
  return { head: `${sentence.slice(0, m.index)} ${turn ? after.slice(turn.index) : ''}`.trim(), tail: turn ? after.slice(0, turn.index) : after };
}
const split = (key, text) => patterns(key).reduce((parts, re) => parts.flatMap(x => x.split(new RegExp(re.source, 'iu'))), [text]).filter(x => x.trim());

// One sentence: what it confirms or orders. null: it is a question, a condition, a postponement or a refusal.
function readSentence(sentence, unnamed) {
  if (/\?[.!…]*$/u.test(sentence) || has('condition', sentence) || has('wait', sentence)) return null;
  let weak = false, strong = false, command = false, extra = 0, all = false, rejects = false, refuses = false;
  // What is excepted and what a project is called do not make a "yes" any less short.
  const counted = text => countWords(unnamed(text));
  for (const raw of clausesOf(exceptSplit(sentence).head)) {
    const clause = withoutFillers(raw) || raw;
    if (has('negation', clause)) {
      // "do not deploy" refuses the sentence; "do not touch the database" only is a remark.
      if (has('operation', clause) || has('weak', clause) || has('strong', clause)) return { refused: true };
      extra += counted(clause);
      continue;
    }
    if (has('reject', clause)) { rejects = true; continue; }
    const isStrong = has('strong', clause), isCommand = has('command', clause) || has('commandLead', clause);
    let rest = clause, isWeak = false;
    for (let i = 0; i < 4; i++) {
      const m = matchOf('weak', rest);
      if (!m || m.index !== 0) break;
      isWeak = true;
      rest = withoutFillers(rest.slice(m[0].length).replace(/^[^\p{L}\p{N}]+/u, ''));
    }
    weak ||= isWeak;
    strong ||= isStrong;
    command ||= isCommand;
    if (!isStrong && !isCommand) extra += counted(strip('strong', rest));
    // "confirm all", "yes, both": next to a confirming word, or the whole clause.
    if (has('all', raw)) {
      const others = countWords(strip('all', strip('strong', strip('weak', clause === raw ? raw : clause))));
      if ((isStrong || isWeak || isCommand || weak || strong) && others <= 2) all = true;
    }
  }
  const consent = strong || command || (weak && !rejects && extra <= BARE_EXTRA);
  return consent ? { command, all, plain: !strong && !command, agreed: strong || weak, explicit: has('explicit', sentence) } : rejects ? { refused: true } : null;
}

// Does this message confirm something (consent), order it (command), speak of all of them (all)? plain: a short
// "yes" with no confirming word, which answers whatever was asked last. agreed: says yes or confirms, not only
// orders. explicit: with a word that only a request for approval is answered with. no: it refuses or cancels something.
// unnamed(text): the text without the names of projects (project-names.mjs).
export function readWord(w, unnamed = text => text) {
  const out = { consent: false, command: false, all: false, plain: false, agreed: false, explicit: false, no: false };
  let firm = false;
  for (const sentence of sentences(unquoted(normal(w.text)))) {
    const hit = readSentence(sentence, unnamed);
    if (!hit) continue;
    if (hit.refused) { out.no = true; continue; }
    out.consent = true;
    out.command ||= hit.command;
    out.all ||= hit.all;
    out.agreed ||= hit.agreed;
    out.explicit ||= hit.explicit;
    firm ||= !hit.plain;
  }
  out.plain = out.consent && !firm;
  return out;
}

// "Enough, I decide from here": closing is the safe side, so it is read generously.
export function saysStop(text) {
  const body = unquoted(normal(text));
  if (body.length > TYPED_LIMIT) return false;
  return sentences(body).some(sentence => {
    if (/\?[.!…]*$/u.test(sentence)) return false;
    if (has('stop', sentence)) return true;
    // "ok, enough": agreement before the stop word is not the point.
    const first = clausesOf(sentence).map(withoutFillers).find(c => c && matchOf('weak', c)?.[0] !== c) || '';
    const m = matchOf('stopBare', first);
    return Boolean(m && m.index === 0 && countWords(first.slice(m[0].length)) <= 1);
  });
}

// "Decide on your own until 10": only an explicit hand-over opens a delegation.
export function saysDelegate(text) {
  const body = unquoted(normal(text));
  const context = has('delegateContext', body) || has('untilRevoked', body) || has('night', body) || has('today', body) || has('until', body) || has('hours', body);
  if (!context) return false;
  // "until I say so" holds a negation of its own in some languages: take the term out before looking for one.
  return sentences(strip('untilRevoked', body)).some(sentence => !/\?[.!…]*$/u.test(sentence) && !has('condition', sentence) &&
    clausesOf(sentence).some(clause => has('delegate', clause) && !has('negation', clause)));
}

// The term the owner named. until null: until he takes it back. Undefined: he named no term.
export function termOf(text, { tz = 'UTC', at = Date.now(), nightEnd = '08:00' } = {}) {
  const body = unquoted(normal(text));
  if (has('untilRevoked', body)) return { until: null };
  const clock = matchOf('until', body);
  if (clock) {
    let hour = Number(clock[1]);
    const part = clock[3] || '';
    if (part && hour < 12 && (has('pm', part) || (hour >= 9 && has('ofNight', part)))) hour += 12;
    if (hour === 12 && part === 'am') hour = 0;
    if (hour === 24) hour = 0;
    const until = nextTime(`${hour}:${clock[2] || '00'}`, tz, at);
    if (until) return { until };
  }
  const span = matchOf('hours', body);
  if (span) {
    const n = /^\d+$/.test(span[1] || '') ? Number(span[1]) : 1;
    if (n > 0) return { until: at + Math.min(n * HOUR, TRUST_MAX_MS) };
  }
  if (has('night', body)) return { until: nextTime(nightEnd, tz, at) };
  if (has('today', body)) return { until: nextTime('00:00', tz, at) };
  return undefined;
}

const escape = text => text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
const nameRe = name => new RegExp(`(?<![\\p{L}\\p{N}_.-])${escape(normal(name))}(?![\\p{L}\\p{N}_-]|\\.[\\p{L}\\p{N}])`, 'u');
// Which of the known projects the text names.
export const namedProjects = (text, keys) => { const body = normal(text); return keys.filter(key => typeof key === 'string' && key !== '_root' && nameRe(key).test(body)); };

// Projects and classes of action the text names, split into what it takes and what it leaves out.
// find: project-names.mjs. unknown: an excepted thing that was not recognized. unclear: what is in and what is out
// cannot be told. named: a project is clearly meant but none was recognized.
export function scopeOf(text, keys, find = body => ({ keys: namedProjects(body, keys), ambiguous: [] })) {
  const included = new Set(), excluded = new Set(), classes = new Set(), ambiguous = [];
  let unknown = '', unclear = false, only = false;
  const read = (part, into) => {
    const hit = find(part);
    for (const key of hit.keys) into.add(key);
    ambiguous.push(...hit.ambiguous);
    return hit.keys.length + hit.ambiguous.length;
  };
  const classesOf = part => {
    const before = classes.size;
    if (has('classRelease', part)) classes.add('release');
    if (has('classRestart', part)) classes.add('restart');
    if (has('classEconomy', part)) classes.add('economy');
    return classes.size > before;
  };
  for (const sentence of sentences(strip('untilRevoked', unquoted(normal(text))))) {
    const { head, tail } = exceptSplit(sentence);
    for (const item of tail.split(/[,;]/u).flatMap(x => split('and', x))) {
      const known = [read(item, excluded), classesOf(item), has('classForbidden', item), /[0-9a-f]{8}/u.test(item)].some(Boolean);
      if (!known && /[\p{L}\p{N}]/u.test(item)) unknown ||= item.trim();
    }
    if (has('only', head)) only = true;
    for (const clause of split('but', head).flatMap(clausesOf)) {
      if (has('leaveOut', clause)) {
        classesOf(clause);
        const count = read(clause, excluded);
        if (count && has('delegate', clause)) unclear = true;
        continue;
      }
      const m = matchOf('without', clause);
      read(m ? clause.slice(0, m.index) : clause, included);
      if (m) { const rest = clause.slice(m.index + m[0].length); read(rest, excluded); classesOf(rest); }
    }
  }
  const unrecognized = !included.size && !excluded.size && !ambiguous.length && sentences(unquoted(normal(text))).some(x => has('toward', x) || only && has('only', x));
  return { included: [...included].filter(k => !excluded.has(k)), excluded: [...excluded], classes: [...classes], ambiguous, unknown, unclear, unrecognized };
}
