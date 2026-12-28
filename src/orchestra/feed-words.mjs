// The owner's answer to the acceptance feed: "the first three yes, redo the fourth: too dark". Pure functions, no state.
// Reads only his own words (owner-words.mjs decides which those are). Whatever can be read in two ways is a problem to
// ask about, never a guess: a remark must not reach another session, and a "yes, but" is not a yes.
//
// English words live here, other languages under the data() key feed.words; every shipped locale is read together.
import { LOCALES, data, t } from '../i18n.mjs';

export const VERDICTS = Object.freeze(['yes', 'redo', 'no', 'later']);
const EN = {
  yes: "yes|yep|yeah|ok|okay|accept(?:ed)?|approved?|take it|i take|good",
  redo: 'redo|rework|remake|do (?:it )?over|fix',
  no: "no|nope|reject(?:ed)?|discard|drop|throw (?:it )?away|don'?t take",
  later: 'next|later|skip|tomorrow',
  ordinals: ['first', 'second', 'third', 'fourth', 'fifth'],
  cardinals: ['one', 'two', 'three', 'four', 'five'],
  first: '(?:the )?first', last: '(?:the )?last',
  digitTail: 'st|nd|rd|th', noun: 'cards?|numbers?|no\\.?|clips?|results?',
  all: 'all|everything', rest: '(?:the )?rest|(?:the )?others', except: 'except(?: for)?|but not', and: 'and', article: 'the', through: 'to|through',
  lead: 'so|well|then|and|please|look|hey|orbit|the feed', polite: 'to|for|too|also|please|thanks|thank you|great|nice|cool|good|is|are|it|them|this|that|and|cards?',
};
const LISTS = new Set(['ordinals', 'cardinals']);
const L = '(?<![\\p{L}\\p{N}_])', R = '(?![\\p{L}\\p{N}_])';

// Alternatives of all languages for one word of the grammar.
function vocabulary() {
  const sets = [EN, ...LOCALES.filter(x => x !== 'en').map(lang => data('feed.words', null, { ORBIT_LANG: lang })).filter(Boolean)];
  const out = {};
  for (const key of Object.keys(EN)) out[key] = LISTS.has(key) ? EN[key].map((_, i) => sets.map(x => x[key][i]).join('|')) : sets.map(x => x[key]).filter(Boolean).join('|');
  return out;
}
let grammar = null;
function rules() {
  if (grammar) return grammar;
  const w = vocabulary(), at = body => new RegExp(body, 'uy'), word = body => `${L}(?:${body})${R}`;
  const number = i => `(?:${w.ordinals[i]}|${i + 1}(?:-?(?:${w.digitTail}))?)`;
  return grammar = {
    verdicts: VERDICTS.map(v => [v, at(word(w[v]))]),
    items: w.ordinals.map((_, i) => at(`(?:(?:${w.article})\\s+)?(?:(?:${w.noun})\\s*|[#\\u2116]\\s*)?${L}${number(i)}${R}(?!\\s*[%:]\\d)`)),
    counted: w.ordinals.map((_, i) => at(`(?:${w.noun})\\s+(?:${w.cardinals[i]})${R}`)),
    first: w.cardinals.map((c, i) => at(`${L}(?:${w.first})\\s+(?:${c}|${i + 1})${R}`)),
    lastFew: w.cardinals.map((c, i) => at(`${L}(?:${w.last})\\s+(?:${c}|${i + 1})${R}`)),
    last: at(word(w.last)), all: at(`${word(w.all)}(?:\\s+(?:${w.cardinals.join('|')}|\\d)${R})?`), rest: at(word(w.rest)), except: at(`[\\s,]*${word(w.except)}\\s*`),
    and: at(`\\s*(?:,\\s*(?:${w.and})\\s+|,\\s*|\\s(?:${w.and})\\s+)`), through: at(`\\s*(?:[-\\u2013\\u2014]\\s*|\\s(?:${w.through})\\s+)`),
    gap: at(`(?:\\s|[-\\u2013\\u2014:]|${word(w.polite)})*`), lead: at(`(?:[\\s,.!:;\\u2013\\u2014-]|${word(w.lead)})*`),
    polite: at(`(?:[\\s,.!;)\\u2013\\u2014-]|${word(w.polite)}|${word(w.lead)})*`), conjunction: new RegExp(`(?:^|[,.;!?\\n\\u2013\\u2014-]|${L}(?:${w.lead}|${w.and}))\\s*$`, 'u'),
  };
}
const hit = (re, text, pos) => { re.lastIndex = pos; const m = re.exec(text); return m ? pos + m[0].length : -1; };

function item(text, pos) {
  const r = rules();
  for (const list of [r.items, r.counted]) for (let i = 0; i < list.length; i++) { const end = hit(list[i], text, pos); if (end > pos) return { n: i + 1, end }; }
  return null;
}
// "2", "1 and 3", "1-3", "the first three", "all except the second", "the rest".
function address(text, pos) {
  const r = rules();
  const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
  for (let i = 0; i < 5; i++) {
    const end = hit(r.first[i], text, pos);
    if (end > pos) return { end, numbers: range(1, i + 1) };
    const tail = hit(r.lastFew[i], text, pos);
    if (tail > pos) return { end: tail, last: i + 1 };
  }
  for (const [key, re] of [['all', r.all], ['rest', r.rest]]) {
    let end = hit(re, text, pos);
    if (end <= pos) continue;
    const left = excepted(text, end);
    return { end: left?.end ?? end, [key]: true, except: left?.numbers || [] };
  }
  const one = item(text, pos);
  if (!one) { const end = hit(r.last, text, pos); return end > pos ? { end, last: 1 } : null; }
  const to = hit(r.through, text, one.end), until = to > 0 ? item(text, to) : null;
  if (until && until.n > one.n) return { end: until.end, numbers: range(one.n, until.n) };
  const numbers = [one.n];
  let end = one.end;
  for (;;) {
    const joint = hit(r.and, text, end), next = joint > 0 ? item(text, joint) : null;
    if (!next) break;
    numbers.push(next.n);
    end = next.end;
  }
  return { end, numbers };
}
function excepted(text, pos) {
  const start = hit(rules().except, text, pos), list = start > pos ? address(text, start) : null;
  if (!list?.numbers) return null;
  const comma = /[\s,]*/uy;
  return { numbers: list.numbers, end: hit(comma, text, list.end) };
}
function verdict(text, pos) {
  for (const [name, re] of rules().verdicts) { const end = hit(re, text, pos); if (end > pos) return { name, end }; }
  return null;
}
// "the fourth: redo" or "redo the fourth".
function command(text, pos) {
  const { gap } = rules();
  const who = address(text, pos);
  if (who) {
    const said = verdict(text, hit(gap, text, who.end));
    return said ? { pos, end: said.end, verdict: said.name, who } : null;
  }
  const said = verdict(text, pos);
  if (!said) return null;
  const about = address(text, hit(gap, text, said.end));
  // "yes, the fourth redo": the number belongs to the verdict after it.
  if (about && !verdict(text, hit(gap, text, about.end))) return { pos, end: about.end, verdict: said.name, who: about };
  return { pos, end: said.end, verdict: said.name, who: null };
}

const boundary = (text, pos) => pos === 0 || !/[\p{L}\p{N}_]/u.test(text[pos - 1]);
const trim = text => text.replace(/^[\s:,;.!)\u2013\u2014-]+|[\s,;\u2013\u2014-]+$/gu, '');

// null: no answer to the feed in this text. Else { commands: [{ verdict, who, note }] } or { problem }.
export function readFeedAnswer(source) {
  const raw = String(source ?? '').split('\n').filter(line => !/^\s*[>|]/u.test(line)).join('\n').replace(/[\u2018\u2019]/gu, "'").trim();
  const folded = raw.toLowerCase().replace(/\u0451/gu, '\u0435');
  const text = folded.length === raw.length ? folded : raw;
  const r = rules(), found = [];
  // Does an answer stand anywhere at all?
  const any = from => { for (let i = from; i < text.length; i++) if (boundary(text, i)) { const c = command(text, i); if (c) return c; } return null; };
  let next = command(text, hit(r.lead, text, 0));
  if (!next) return any(0) ? { problem: t('It is not clear what the answer refers to.') } : null;
  while (next) {
    const current = next;
    next = null;
    let end = current.end;
    if (['yes', 'later'].includes(current.verdict)) {
      if (current.who?.all || current.who?.rest) {
        const left = excepted(text, end);
        if (left) { current.who.except = [...current.who.except, ...left.numbers]; end = left.end; }
      }
      const after = hit(r.polite, text, end);
      if (after < text.length) {
        next = command(text, after);
        // "Yes, but fix the light", "yes if ...", "yes?" - not a yes.
        if (!next || !next.who || (!current.who && next.verdict === current.verdict)) return { problem: current.verdict === 'yes' ? t('The yes comes with a reservation: accept it or send it back?') : t('It is not clear what the answer refers to.') };
      }
      found.push({ verdict: current.verdict, who: current.who, note: '' });
      continue;
    }
    // A remark or a reason goes on until the next numbered answer, which has to start its own clause.
    let stop = text.length;
    for (let i = end; i < text.length; i++) {
      if (!boundary(text, i) || /\s/u.test(text[i])) continue;
      const c = command(text, i);
      if (!c?.who) continue;
      if (!r.conjunction.test(text.slice(end, i))) {
        if (address(text, i) && address(text, i).end < c.end) return { problem: t('It is not clear where the remark ends and the next answer begins.') };
        continue;
      }
      stop = i;
      next = c;
      break;
    }
    if (/^\s*\?/u.test(text.slice(end))) return { problem: t('It is not clear what the answer refers to.') };
    let from = end, name = current.verdict, who = current.who;
    if (name === 'no') {
      // "No, redo it: ..." is a remark, not a refusal.
      const start = from + /^[\s,.:;!\u2013\u2014-]*/u.exec(text.slice(from))[0].length, again = verdict(text, start);
      if (again?.name === 'redo') {
        name = 'redo'; from = again.end;
        if (next && !who && next.verdict === 'redo' && next.pos === start) { found.push({ verdict: 'redo', who: next.who, note: null, from: next.end }); }
      }
    }
    if (found.at(-1)?.note === null) { found.pop(); continue; } // "no, redo the fourth": the next command says it all
    const joint = next ? text.slice(from, stop).replace(new RegExp(`${L}(?:${vocabulary().and}|${vocabulary().lead})\\s*$`, 'u'), '') : text.slice(from, stop);
    found.push({ verdict: name, who, note: trim(raw.slice(from, from + joint.length)) });
  }
  return { commands: found };
}

// cards: [{ n, open }] of the feed the owner sees; replied: the number of the card he answered, if he did.
// -> { answers: [{ n, verdict, note }] } or { problem }.
export function resolveFeedAnswer(read, cards, replied = null) {
  if (!read || read.problem) return read;
  const numbers = cards.map(x => x.n), open = cards.filter(x => x.open).map(x => x.n), out = new Map();
  const named = new Set(read.commands.flatMap(c => c.who?.numbers || []));
  for (const c of read.commands) {
    let list;
    if (!c.who) {
      if (replied != null) list = [replied];
      else if (open.length === 1) list = open;
      else return { problem: t('Several cards are open ({list}). Which one is this about?', { list: open.join(', ') || numbers.join(', ') }) };
    } else if (c.who.numbers) list = c.who.numbers;
    else if (c.who.last) list = numbers.slice(-c.who.last);
    else list = (c.who.rest ? open.filter(n => !named.has(n) && !out.has(n)) : open).filter(n => !c.who.except.includes(n));
    const missing = list.filter(n => !numbers.includes(n));
    if (missing.length) return { problem: t('There is no card {list} in the feed; the cards are {all}.', { list: missing.join(', '), all: numbers.join(', ') }) };
    // One remark is about one card: it must not reach the sessions of others.
    if (c.verdict === 'redo' && new Set(list).size > 1 && c.note) return { problem: t('One remark for several cards ({list}). Which one is it about?', { list: list.join(', ') }) };
    for (const n of new Set(list)) {
      if (out.has(n) && out.get(n).verdict !== c.verdict) return { problem: t('Two different answers about card {n}. Which one counts?', { n }) };
      if (!out.has(n)) out.set(n, { n, verdict: c.verdict, note: c.note || '' });
    }
  }
  return out.size ? { answers: [...out.values()].sort((a, b) => a.n - b.n) } : { problem: t('It is not clear what the answer refers to.') };
}
