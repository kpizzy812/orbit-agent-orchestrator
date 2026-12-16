// Russian text normalisation for the orchestrator memory: a Snowball Russian stemmer plus Russian stop words.
// Loaded through the locale catalog hook ('memory.text.stem' / 'memory.text.stopwords'), see src/orchestra/memory-text.mjs.
//
// The algorithm follows the Snowball Russian specification
// (Snowball project, BSD-3-Clause, (c) Martin Porter, Richard Boulton),
// implemented here without dependencies. A light post-step joins forms such as the verbal and noun variants of one root.

const RU_VOWELS = new Set([...'аеиоуыэюя']);
const byLength = (list) => list.split(/\s+/).filter(Boolean).sort((a, b) => b.length - a.length);

const PERFECTIVE_1 = byLength('в вши вшись');
const PERFECTIVE_2 = byLength('ив ивши ившись ыв ывши ывшись');
const REFLEXIVE = byLength('ся сь');
const ADJECTIVE = byLength('ее ие ые ое ими ыми ей ий ый ой ем им ым ом его ого ему ому их ых ую юю ая яя ою ею');
const PARTICIPLE_1 = byLength('ем нн вш ющ щ');
const PARTICIPLE_2 = byLength('ивш ывш ующ');
const VERB_1 = byLength('ла на ете йте ли й л ем н ло но ет ют ны ть ешь нно');
const VERB_2 = byLength('ила ыла ена ейте уйте ите или ыли ей уй ил ыл им ым ен ило ыло ено ят ует уют ит ыт ены ить ыть ишь ую ю');
const NOUN = byLength('а ев ов ие ье е иями ями ами еи ии и ией ей ой ий й иям ям ием ем ам ом о у ах иях ях ы ь ю ию ью я');
const DERIVATIONAL = byLength('ост ость');

// Самое длинное окончание из списков, начинающееся не левее `from`.
function longest(word, groups, from) {
  let best = null;
  for (const [list, needAorYa] of groups) {
    for (const end of list) {
      if (best && end.length <= best.end.length) break;
      const start = word.length - end.length;
      if (start >= from && word.endsWith(end)) {
        best = { end, needAorYa };
        break;
      }
    }
  }
  return best;
}

// Удаляет окончание; для группы 1 требует перед ним «а»/«я» внутри RV.
function cut(word, groups, from) {
  const m = longest(word, groups, from);
  if (!m) return null;
  const start = word.length - m.end.length;
  if (m.needAorYa) {
    const prev = word[start - 1];
    if (start - 1 < from || (prev !== 'а' && prev !== 'я')) return null;
  }
  return word.slice(0, start);
}

function ruSnowball(word) {
  const n = word.length;
  let rv = n;
  for (let i = 0; i < n; i++) if (RU_VOWELS.has(word[i])) { rv = i + 1; break; }
  // R1/R2: после первой пары «гласная + согласная».
  const regionAfter = (from) => {
    for (let i = from + 1; i < n; i++) if (!RU_VOWELS.has(word[i]) && RU_VOWELS.has(word[i - 1])) return i + 1;
    return n;
  };
  const r1 = regionAfter(0);
  const r2start = regionAfter(r1);

  let w = word;
  // Шаг 1.
  let r = cut(w, [[PERFECTIVE_1, true], [PERFECTIVE_2, false]], rv);
  if (r !== null) w = r;
  else {
    r = cut(w, [[REFLEXIVE, false]], rv);
    if (r !== null) w = r;
    // adjectival: окончание прилагательного + необязательное причастное
    let done = false;
    const adj = cut(w, [[ADJECTIVE, false]], rv);
    if (adj !== null) {
      w = adj;
      const part = cut(w, [[PARTICIPLE_1, true], [PARTICIPLE_2, false]], rv);
      if (part !== null) w = part;
      done = true;
    }
    if (!done) {
      const v = cut(w, [[VERB_1, true], [VERB_2, false]], rv);
      if (v !== null) { w = v; done = true; }
    }
    if (!done) {
      const nn = cut(w, [[NOUN, false]], rv);
      if (nn !== null) w = nn;
    }
  }
  // Шаг 2.
  if (w.endsWith('и') && w.length - 1 >= rv) w = w.slice(0, -1);
  // Шаг 3: словообразовательный суффикс в R2.
  const d = cut(w, [[DERIVATIONAL, false]], Math.max(r2start, 0));
  if (d !== null) w = d;
  // Шаг 4.
  if (w.endsWith('ейше') && w.length - 4 >= rv) {
    w = w.slice(0, -4);
    if (w.endsWith('нн')) w = w.slice(0, -1);
  } else if (w.endsWith('ейш') && w.length - 3 >= rv) {
    w = w.slice(0, -3);
    if (w.endsWith('нн')) w = w.slice(0, -1);
  } else if (w.endsWith('нн') && w.length - 2 >= rv) {
    w = w.slice(0, -1);
  } else if (w.endsWith('ь') && w.length - 1 >= rv) {
    w = w.slice(0, -1);
  }
  return w;
}

// Защита от слишком агрессивного отсечения (лимит -> лим из-за глагольного «ит»).
function ruStem(word) {
  const s = ruSnowball(word);
  if (s.length >= 4 || word.length < 5) return s;
  return cut(word, [[NOUN, false]], 0) ?? word;
}

// Доводчик поверх Snowball: срезает остаточную гласную/й и суффикс -ов/-ев (глагольные -ова-/-ева-).
function ruTune(w) {
  if (w.length >= 4 && (RU_VOWELS.has(w[w.length - 1]) || w.endsWith('й'))) w = w.slice(0, -1);
  if (w.length >= 7 && (w.endsWith('ов') || w.endsWith('ев'))) w = w.slice(0, -2);
  return w;
}

// Stems one normalised (lower-case, no yo) Cyrillic word; anything else is returned unchanged.
function stemRussian(w) {
  return /^[\u0430-\u044f]+$/.test(w) && w.length > 3 ? ruTune(ruStem(w)) : w;
}

export default {
  'memory.text.stem': stemRussian,
  'memory.text.stopwords': `
и в во не что он на я с со как а то все она так его но да ты к у же вы за бы по только ее мне было вот от меня еще нет о из ему теперь когда даже ну вдруг ли если уже или ни быть был него до вас нибудь опять уж вам сказал ведь там потом себя ничего ей может они тут где есть надо ней для мы тебя их чем была сам чтоб без будто чего раз тоже себе под будет ж тогда кто этот того потому этого какой совсем ним здесь этом один почти мой тем чтобы нее сейчас были куда зачем всех никогда можно при наконец два об другой хоть после над больше тот через эти нас про всего них какая много разве три эту моя впрочем хорошо свою этой перед иногда лучше чуть том нельзя такой им более всегда конечно всю между
нужно нужна нужен нужны это эта эти этих этим этими такое такие также либо ещё очень какие какое какой какую каким каких чей чья свой своя свои своих будут буду будем была были быть является являются стал стала стали стоит можем могу может могут должен должна должно должны хочу хочет хотим просто сюда туда там тут вот пока либо ибо причем кстати например итого
`,
};
