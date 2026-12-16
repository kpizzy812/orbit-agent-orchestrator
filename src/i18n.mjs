// Orbit is English by default. Other languages are optional catalogs (Russian ships in the repo; select it with ORBIT_LANG=ru):
// src/locales/<lang>/*.mjs, each `export default { 'English text': 'translation', ... }`.
// Use t('English text {name}', { name }) for anything a person reads (chat replies, buttons, prompts).
// The English text itself is the key, so without a catalog (or with ORBIT_LANG unset) t() returns it unchanged.
import { existsSync, readdirSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const LOCALES = Object.freeze(['en', 'ru']);

export function locale(env = process.env) {
  return /^ru(?:[_-]|$)/i.test(String(env?.ORBIT_LANG || '').trim()) ? 'ru' : 'en';
}

const LOCALES_DIR = fileURLToPath(new URL('./locales/', import.meta.url));
const catalogs = new Map();   // lang -> { 'English': 'translation' }

async function load(lang) {
  const dir = `${LOCALES_DIR}${lang}/`;
  const merged = {};
  if (existsSync(dir)) {
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.mjs')).sort()) {
      Object.assign(merged, (await import(pathToFileURL(dir + file).href)).default || {});
    }
  }
  return merged;
}
// Loaded once at startup (top-level await) so t() stays synchronous everywhere.
for (const lang of LOCALES) if (lang !== 'en') catalogs.set(lang, await load(lang));

export const format = (text, params) => (params ? text.replace(/\{(\w+)\}/g, (m, k) => (k in params ? String(params[k]) : m)) : text);

export function t(text, params, env = process.env) {
  const lang = locale(env);
  return format((lang !== 'en' && catalogs.get(lang)?.[text]) || text, params);
}

// Language-specific DATA (command words, regexes, word lists). The English value lives in the code; a catalog may
// override it under a dotted key: data('voice.approve.words', ['yes', 'approve']). Never put non-English text in code.
export function data(key, english, env = process.env) {
  const lang = locale(env);
  return (lang !== 'en' && catalogs.get(lang)?.[key]) || english;
}
