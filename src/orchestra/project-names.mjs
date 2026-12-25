// The names the owner calls his projects by, read from his own words: "yes, do it for <alias>". A name is a project's
// key, the title and aliases on its card (/card set) or its topic's title. None of them lives in the code, and none is
// read from a repository: a worker can rewrite a README, so it must not say which project the owner's "yes" is about.
// Names are compared by word stems, so any grammatical case of the owner's language matches.
import { LOCALES, data } from '../i18n.mjs';
import { namedProjects, normal } from './owner-words.mjs';

const patterns = key => LOCALES.filter(lang => lang !== 'en').map(lang => data(`words.${key}`, null, { ORBIT_LANG: lang })).filter(x => x instanceof RegExp);

export function stem(word) {
  let out = word;
  for (const re of patterns('stemEnding')) {
    const m = re.exec(out);
    if (m && m.index >= 3) out = out.slice(0, m.index);
  }
  for (const re of patterns('stemTail')) while (out.length > 3 && re.test(out)) out = out.replace(re, '');
  for (const re of patterns('stemFleeting')) out = out.replace(re, '$1');
  return out;
}
const tokens = text => [...text.matchAll(/[\p{L}\p{N}]+/gu)].map(m => ({ stem: stem(m[0]), at: m.index, end: m.index + m[0].length }));

// rows: [{ key, name }].
// find(text): { keys: the projects named, ambiguous: [{ said, keys }] names that fit several, rest: text without them }.
export function createNamer(keys = [], rows = []) {
  const known = keys.filter(key => typeof key === 'string' && key && key !== '_root');
  const index = new Map();
  let longest = 1;
  const add = (name, key, exact) => {
    const parts = tokens(normal(name)).map(x => x.stem);
    if (!parts.length || parts.join('').length < 3) return;
    longest = Math.max(longest, parts.length);
    const phrase = parts.join(' ');
    const entry = index.get(phrase) || new Map();
    entry.set(key, entry.get(key) === true || exact);
    index.set(phrase, entry);
  };
  for (const key of known) add(key, key, true);
  for (const row of rows) if (known.includes(row.key)) add(row.name, row.key, false);
  return function find(text) {
    const body = normal(text);
    // A key is matched as it is written, so that a file or a longer name is not taken for it.
    const written = new Set(namedProjects(body, known));
    const found = new Set(), ambiguous = [], spans = [];
    const words = tokens(body);
    for (let i = 0; i < words.length; i++) {
      for (let size = Math.min(longest, words.length - i); size > 0; size--) {
        const entry = index.get(words.slice(i, i + size).map(x => x.stem).join(' '));
        if (!entry) continue;
        const fits = [...entry].filter(([key, exact]) => !exact || written.has(key)).map(([key]) => key);
        if (!fits.length) continue;
        const span = [words[i].at, words[i + size - 1].end];
        if (fits.length === 1) found.add(fits[0]);
        else ambiguous.push({ said: body.slice(...span), keys: fits });
        spans.push(span);
        i += size - 1;
        break;
      }
    }
    let rest = body;
    for (const [from, to] of spans.reverse()) rest = `${rest.slice(0, from)} ${rest.slice(to)}`;
    return { keys: [...found], ambiguous, rest };
  };
}
