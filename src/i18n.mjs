// Orbit is English by default. Other languages are optional catalogs (Russian ships in the repo). The language follows the user's Telegram language_code; ORBIT_LANG=<lang> forces one:
// src/locales/<lang>/*.mjs, each `export default { 'English text': 'translation', ... }`.
// Use t('English text {name}', { name }) for anything a person reads (chat replies, buttons, prompts).
// The English text itself is the key, so without a catalog (or with ORBIT_LANG unset) t() returns it unchanged.
import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, readdirSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const LOCALES = Object.freeze(['en', 'ru']);

// Language resolution, most specific first:
//   1. ORBIT_LANG in the environment: an explicit operator override, applies to everyone.
//   2. The language of the user whose update is being handled (withLocale, from Telegram's language_code).
//   3. The last language seen from this process's owner (setDefaultLocale), for background work without a request.
//   4. English.
const scope = new AsyncLocalStorage();
let fallback = 'en';
export const localeFromTelegram = (code) => /^ru(?:[_-]|$)/i.test(String(code || '').trim()) ? 'ru' : 'en';
export const withLocale = (lang, fn) => scope.run(LOCALES.includes(lang) ? lang : 'en', fn);
export function setDefaultLocale(lang) { if (LOCALES.includes(lang)) fallback = lang; }

export function locale(env = process.env) {
  const forced = String(env?.ORBIT_LANG || '').trim();
  if (forced) return localeFromTelegram(forced);
  // A caller that passes its own env object (config checks, tests) never inherits the request language.
  return env === process.env ? (scope.getStore() || fallback) : 'en';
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
