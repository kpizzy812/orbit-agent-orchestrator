// Russian texts of the voice setup screens, the notice and the hint for agents.
import baseTest from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { withLocale } from '../../src/i18n.mjs';
import { createVoiceKeyStore } from '../../src/voice/voice-keys.mjs';
import { createVoiceSetup } from '../../src/voice/voice-setup.mjs';
import { voiceHelpNote } from '../../src/voice/voice-help.mjs';

delete process.env.ORBIT_LANG; // a forced language wins over withLocale

const has = fs.existsSync(new URL('../../src/locales/ru/voice.mjs', import.meta.url));
const test = has ? baseTest : baseTest.skip;

test('voice setup speaks Russian', () => {
  const store = createVoiceKeyStore({ filePath: path.join(os.tmpdir(), 'orbit-no-such-dir', 'voice.env') });
  const voice = createVoiceSetup({ store });
  withLocale('ru', () => {
    for (const p of [voice.menu(), voice.prompt('STT_API_KEY'), voice.prompt('FISH_API_KEY'), voice.prompt('FISH_VOICE_ID'), voice.notice({ privateChat: true }), voice.notice({ privateChat: false, chatUrl: 'https://example.org' })]) {
      for (const line of [...p.text.split('\n').filter(Boolean), ...p.reply_markup.inline_keyboard.flat().map(b => b.text)]) assert.match(line, /[а-яё]/i);
    }
    assert.match(voiceHelpNote('Почему не работают ГС?', { stt: '', fish: '' }), /СПРАВКА БОТА/);
    assert.equal(voiceHelpNote('Почини форму входа', { stt: '', fish: '' }), '');
  });
});
