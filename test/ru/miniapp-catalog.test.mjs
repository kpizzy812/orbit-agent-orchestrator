// Private (not exported): every literal t()/data() key used by the Mini App, Vast and RTC sources has a Russian entry.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = path.resolve('src');
const skip = !existsSync(path.join(root, 'locales/ru/miniapp.mjs'));

function files(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const file = path.join(dir, name);
    if (name === 'locales') continue;
    if (statSync(file).isDirectory()) files(file, out);
    else if (/\.(mjs|js|html)$/.test(name)) out.push(file);
  }
  return out;
}

test('Mini App / Vast / RTC translation keys exist in the Russian catalogs', { skip }, async () => {
  const sources = [...files(path.join(root, 'miniapp')), ...files(path.join(root, 'vast')), path.join(root, 'voice/rtc/probe.mjs')];
  const catalog = {
    // Attachment prompts are shared with Telegram. Node loads both catalogs.
    ...(await import(pathToFileURL(path.join(root, 'locales/ru/bot.mjs')).href)).default,
    ...(await import(pathToFileURL(path.join(root, 'locales/ru/miniapp.mjs')).href)).default,
    ...(await import(pathToFileURL(path.join(root, 'locales/ru/vast.mjs')).href)).default,
  };
  const web = (await import(pathToFileURL(path.join(root, 'miniapp/web/locales/ru.js')).href)).default;
  const missing = [];
  let scanned = 0;
  for (const file of sources) {
    const text = readFileSync(file, 'utf8');
    const keys = new Set();
    for (const m of text.matchAll(/(?<![\w.$])(?:t|data|i18nData)\(\s*'((?:[^'\\\n]|\\.)*)'/g)) keys.add(m[1].replace(/\\'/g, "'").replace(/\\n/g, '\n'));
    if (file.endsWith('.html')) {
      for (const m of text.matchAll(/<([a-z0-9]+)\b[^>]*\bdata-i18n(?:\s[^>]*)?>([^<]*)</g)) keys.add(m[2].trim());
      for (const m of text.matchAll(/<[^>]*data-i18n-attrs="([^"]+)"[^>]*>/g)) {
        for (const attr of m[1].split(/\s+/)) {
          const value = m[0].match(new RegExp(`\\s${attr}="([^"]*)"`));
          if (value) keys.add(value[1]);
        }
      }
      const title = text.match(/<title>([^<]*)<\/title>/);
      if (title) keys.add(title[1]);
    }
    scanned += keys.size;
    const dictionary = file.includes(`${path.sep}web${path.sep}`) ? web : catalog;
    for (const key of keys) if (!Object.hasOwn(dictionary, key) || !Object.hasOwn(catalog, key)) missing.push(`${path.relative(root, file)}: ${key}`);
  }
  assert.ok(scanned > 150, `only ${scanned} keys found`);
  assert.deepEqual(missing, []);
});

test('the web dictionary has no unused keys', { skip }, async () => {
  const web = (await import(pathToFileURL(path.join(root, 'miniapp/web/locales/ru.js')).href)).default;
  const used = new Set();
  for (const file of files(path.join(root, 'miniapp'))) {
    const text = readFileSync(file, 'utf8');
    for (const m of text.matchAll(/(?<![\w.$])(?:t|data|i18nData)\(\s*'((?:[^'\\\n]|\\.)*)'/g)) used.add(m[1]);
    if (file.endsWith('.html')) {
      for (const m of text.matchAll(/data-i18n[^>]*>([^<]*)</g)) used.add(m[1].trim());
      for (const m of text.matchAll(/(?:placeholder|aria-label|title)="([^"]*)"/g)) used.add(m[1]);
      const title = text.match(/<title>([^<]*)<\/title>/);
      if (title) used.add(title[1]);
    }
  }
  const unused = Object.keys(web).filter(key => !used.has(key));
  assert.deepEqual(unused, []);
});
