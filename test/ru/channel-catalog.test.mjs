// Every literal t()/data() key of the channel assistant has a Russian entry, and no Cyrillic leaks into its code.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const dir = path.resolve('src/channel');
const files = readdirSync(dir).filter((f) => f.endsWith('.mjs')).map((f) => path.join(dir, f));

test('channel assistant: Russian catalog covers every key, source files stay English', async () => {
  const catalog = (await import(pathToFileURL(path.resolve('src/locales/ru/channel.mjs')).href)).default;
  const missing = [];
  for (const file of files) {
    const src = readFileSync(file, 'utf8');
    assert.equal(/[Ѐ-ӿ]/.test(src), false, `${path.basename(file)} contains Cyrillic`);
    for (const m of src.matchAll(/\bt\(\s*'((?:[^'\\]|\\.)*)'/g)) {
      const key = m[1].replace(/\\'/g, "'").replace(/\\"/g, '"');
      if (!(key in catalog)) missing.push(key);
    }
    for (const m of src.matchAll(/\bdata\(\s*'([\w.]+)'/g)) if (!(m[1] in catalog)) missing.push(m[1]);
  }
  assert.deepEqual(missing, []);
  for (const key of ['channel.ad_words', 'channel.digest_words', 'channel.boost_words', 'channel.folders']) assert.ok(Array.isArray(catalog[key]), key);
});
