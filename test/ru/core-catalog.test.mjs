// Private: every t('...') / data('...') key used by the core files exists in the Russian catalog.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const catalogFile = new URL('../../src/locales/ru/core.mjs', import.meta.url);
const skip = !fs.existsSync(new URL('../../src/locales/ru', import.meta.url));
const root = new URL('../../', import.meta.url).pathname;
const files = [
  ...fs.readdirSync(path.join(root, 'src/bot')).filter(f => f.endsWith('.mjs') && f !== 'bot.mjs').map(f => `src/bot/${f}`),
  ...fs.readdirSync(path.join(root, 'src/agents')).map(f => `src/agents/${f}`),
  ...fs.readdirSync(path.join(root, 'src/gateway')).map(f => `src/gateway/${f}`),
  'src/config.mjs', 'scripts/setup.mjs', 'scripts/doctor.mjs', 'scripts/provision-user.mjs', 'scripts/worker-recovery.mjs',
  'scripts/worktree-guard.mjs', 'scripts/orchestra-call.mjs', 'scripts/agent-bridge.mjs', 'scripts/custom-fish-voice.mjs', 'scripts/fish-samples.mjs',
];
const CALL = /(?<![\w.$])(t|data|tr)\(\s*('(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`[^`$\n]*`)/g;

test('every t()/data() key of the core files is in the ru catalog', { skip }, async () => {
  const catalog = skip ? {} : (await import(catalogFile.href)).default;
  const missing = [];
  for (const file of files) {
    const src = fs.readFileSync(path.join(root, file), 'utf8');
    for (const m of src.matchAll(CALL)) {
      const key = Function(`return ${m[2]}`)();
      if (!(key in catalog)) missing.push(`${file}: ${key}`);
    }
  }
  assert.deepEqual(missing, []);
});
