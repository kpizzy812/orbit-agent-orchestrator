// Mini App i18n. English is the source language: the English text is the dictionary key.
// Browser: an OPTIONAL translation dictionary (./locales/<lang>.js, `export default { 'English': 'translation' }`)
// is loaded for matching languages; when the file is missing (the public build) the UI is simply English.
// Node: some of these modules are shared with the server voice pipeline, so they use the server catalog (src/i18n.mjs).
const isNode = typeof process !== 'undefined' && !!process.versions?.node;
const lang = isNode ? '' : String(globalThis.Telegram?.WebApp?.initDataUnsafe?.user?.language_code || navigator.language || '').toLowerCase();
let dict = {};
let core;
if (isNode) core = await import('../../i18n.mjs');
else if (/^ru(?:[-_]|$)/.test(lang)) {
  try { dict = (await import('./locales/ru.js')).default || {}; } catch { /* no overlay: English */ }
}
const translated = Object.keys(dict).length > 0;

export const t = core ? core.t : (text, params) => {
  const out = dict[text] ?? text;
  return params ? out.replace(/\{(\w+)\}/g, (m, k) => (k in params ? String(params[k]) : m)) : out;
};
// Language-specific data (regexes, word lists): English value in code, optional override under a dotted key.
export const data = core ? core.data : (key, english) => dict[key] ?? english;

// Static HTML is written in English. Elements with data-i18n get their text translated (the trimmed text is the key);
// data-i18n-attrs="title aria-label placeholder" translates those attributes the same way.
export function applyI18n(root = globalThis.document) {
  if (!translated || !root) return;
  for (const node of root.querySelectorAll('[data-i18n]')) node.textContent = t(node.textContent.trim());
  for (const node of root.querySelectorAll('[data-i18n-attrs]')) {
    for (const attr of node.dataset.i18nAttrs.split(/\s+/).filter(Boolean)) {
      if (node.hasAttribute(attr)) node.setAttribute(attr, t(node.getAttribute(attr)));
    }
  }
  if (root === globalThis.document) {
    document.documentElement.lang = lang.slice(0, 2);
    document.title = t(document.title);
  }
}
applyI18n();
