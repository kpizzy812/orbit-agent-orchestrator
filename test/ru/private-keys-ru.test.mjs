// Private: Russian locale coverage for Settings -> Vast & Hugging Face keys.
import baseTest from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { withLocale } from '../../src/i18n.mjs';
import { createVastKeyStore } from '../../src/private/vast-keys.mjs';
import { createSecretInput } from '../../src/private/secret-input.mjs';

delete process.env.ORBIT_LANG; // a forced language wins over withLocale

const test = (...a) => (fs.existsSync(new URL('../../src/locales/ru/private.mjs', import.meta.url)) ? baseTest(...a) : baseTest.skip(...a));

test('Russian locale renders Settings -> Vast & Hugging Face keys and all private.mjs keys exist', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-keys-ru-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createVastKeyStore({ filePath: path.join(dir, 'vast.env') });
  const ctrl = createSecretInput({ state: { secretInput: null }, store, ownerId: 123, isTrusted: true, tmaUrl: 'https://example.org' });
  const ctx = { chat: { id: 123, type: 'private' }, from: { id: 123 }, threadId: 0 };

  withLocale('ru', () => {
    const s = ctrl.settingsMenu(ctx);
    assert.match(s.text, /Настройки/);
    assert.ok(s.reply_markup.inline_keyboard.flat().some(b => /Ключи Vast и Hugging Face/.test(b.text)));
    const k = ctrl.keysMenu(ctx);
    assert.match(k.text, /Ключи Vast и Hugging Face/);
    assert.match(k.text, /не настроен/);
    assert.ok(k.reply_markup.inline_keyboard.flat().some(b => /Защищённая форма/.test(b.text)));
  });

  // Verify every t() key in vast-keys.mjs and secret-input.mjs exists in src/locales/ru/private.mjs.
  const catalog = (await import('../../src/locales/ru/private.mjs')).default;
  const CALL = /(?<![\w.$])t\(\s*('(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*")/g;
  const missing = [];
  for (const file of ['src/private/vast-keys.mjs', 'src/private/secret-input.mjs']) {
    const src = fs.readFileSync(path.resolve(file), 'utf8');
    for (const m of src.matchAll(CALL)) {
      const key = Function(`return ${m[1]}`)();
      if (!(key in catalog)) missing.push(`${file}: ${key}`);
    }
  }
  assert.deepEqual(missing, []);
});
