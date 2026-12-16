// Light text normalisation for the orchestrator memory: tokenising, stop words and stemming.
//
// English is handled here by a small Porter-like stemmer. Other languages plug in through the locale
// catalog: data('memory.text.stem') is a function (word -> stem) and data('memory.text.stopwords') a
// whitespace-separated word list (Russian ships in src/locales/ru/memory-text.mjs). The Russian hook is
// applied to Cyrillic words whatever ORBIT_LANG is, because card text keeps the language it was written in.

import { data } from '../i18n.mjs';

const CACHE_MAX = 5000;
const cache = new Map();
const ruEnv = { ORBIT_LANG: 'ru' };
const localStem = data('memory.text.stem', null, ruEnv);

function enStem(word) {
  let w = word;
  if (w.length <= 3) return w;
  // Plural / third person singular.
  if (w.endsWith('sses')) w = w.slice(0, -2);
  else if (w.endsWith('ies') && w.length > 4) w = `${w.slice(0, -3)}y`;
  else if (/(?:x|z|ch|sh)es$/.test(w)) w = w.slice(0, -2);
  else if (w.endsWith('s') && !/(?:ss|us|is)$/.test(w)) w = w.slice(0, -1);
  // One suffix.
  const undouble = (s) => (/([^aeiouylsz])\1$/.test(s) && s.length >= 4 ? s.slice(0, -1) : s);
  const hasVowel = (s) => /[aeiouy]/.test(s);
  if (w.endsWith('ing') && w.length - 3 >= 3 && hasVowel(w.slice(0, -3))) w = undouble(w.slice(0, -3));
  else if (w.endsWith('ed') && !w.endsWith('eed') && w.length - 2 >= 3 && hasVowel(w.slice(0, -2))) w = undouble(w.slice(0, -2));
  else if (w.endsWith('ness') && w.length - 4 >= 4) w = w.slice(0, -4);
  else if (w.endsWith('ment') && w.length - 4 >= 4) w = w.slice(0, -4);
  else if (w.endsWith('ly') && w.length - 2 >= 4) w = w.slice(0, -2);
  // One form for create/created/creating.
  if (w.length >= 4 && w.endsWith('e')) w = w.slice(0, -1);
  return w;
}

function normalize(word) {
  return String(word).normalize('NFKC').toLowerCase().replace(/\u0451/g, '\u0435');
}

function stemNormalized(w) {
  if (/^[\u0400-\u04ff]+$/.test(w)) return localStem ? localStem(w) : w;
  if (/^[a-z]+$/.test(w)) return enStem(w);
  return w;
}

function cachedStem(w) {
  let s = cache.get(w);
  if (s === undefined) {
    if (cache.size > CACHE_MAX) cache.clear();
    s = stemNormalized(w);
    cache.set(w, s);
  }
  return s;
}

export function stem(word) {
  if (typeof word !== 'string' || !word) return '';
  return cachedStem(normalize(word));
}

const STOP_RAW = `
the a an of to for and is are was were be been being with how what which who whom whose when where why that this these those it its in on at by from as or not no but if then than so such into onto over under about up out off do does did done can could will would shall should may might must have has had having i you he she we they me him her us them my your his our their am there here also just very more most some any all each other too only own same both few
` + (data('memory.text.stopwords', '', ruEnv) || '');

export const STOPWORDS = new Set(STOP_RAW.split(/\s+/).filter(Boolean).map(normalize));

export function terms(text, limit = 2048) {
  if (typeof text !== 'string' || !text) return [];
  const cap = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 2048;
  const tokens = text.slice(0, cap).match(/[\p{L}\p{N}]+/gu);
  if (!tokens) return [];
  const out = [];
  for (const raw of tokens) {
    const w = normalize(raw);
    if (w.length < 2 || STOPWORDS.has(w)) continue;
    out.push(cachedStem(w));
  }
  return out;
}

export function termSet(text, limit) {
  return new Set(terms(text, limit));
}
