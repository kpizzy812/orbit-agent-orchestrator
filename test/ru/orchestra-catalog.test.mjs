// Private: every t('...') / data('...') key used by the orchestra, hosted and voice files exists in the Russian catalogs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const dir = new URL('../../src/locales/ru/', import.meta.url);
const skip = !fs.existsSync(dir);
const root = new URL('../../', import.meta.url).pathname;
const list = (d) => fs.readdirSync(path.join(root, d)).filter((f) => f.endsWith('.mjs')).map((f) => `${d}/${f}`);
const files = [...list('src/orchestra'), ...list('src/hosted'), ...list('src/voice'), 'runner/orbit-runner.mjs'];
const CALL = /(?<![\w.$])(t|data|langData)\(\s*('(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\$]|\\.)*`)/g;

test('every t()/data() key of the orchestra, hosted and voice files is in the ru catalog', { skip }, async () => {
  const catalog = {};
  if (!skip) for (const f of ['orchestra', 'voice', 'hosted']) Object.assign(catalog, (await import(new URL(`${f}.mjs`, dir).href)).default);
  const missing = [];
  let seen = 0;
  for (const file of files) {
    const src = fs.readFileSync(path.join(root, file), 'utf8');
    for (const m of src.matchAll(CALL)) {
      const key = Function(`return ${m[2]}`)();
      seen++;
      if (!(key in catalog)) missing.push(`${file}: ${key.slice(0, 80)}`);
    }
  }
  assert.ok(skip || seen > 100);
  assert.deepEqual(missing, []);
});
