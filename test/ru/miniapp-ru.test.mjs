// Private (not exported): Russian behaviour of the shared Mini App modules is unchanged in production.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';

const skip = !existsSync('src/locales/ru/miniapp.mjs');
process.env.ORBIT_LANG = 'ru';

test('speech filters keep the Russian vocabulary', { skip }, async () => {
  const { isSpeechNoise, speechText } = await import('../../src/miniapp/web/speech.js');
  assert.equal(isSpeechNoise('Эх...'), true);
  assert.equal(isSpeechNoise('кхм'), true);
  assert.equal(isSpeechNoise('проверь сервер'), false);
  assert.equal(speechText('2 * 3'), '2 умножить на 3');
  assert.equal(speechText('Урок: не читать'), '');
  assert.match(speechText('см. https://example.invalid/x'), /\[ссылка\]/);
  assert.match(speechText('пароль: hunter2 ok'), /\[скрыто\]/);
});

test('setup checklist is Russian', { skip }, async () => {
  const { readinessText } = await import('../../src/miniapp/web/checklist.js');
  const text = readinessText({ installed: false, selected: false, authenticated: false, projects: false, ready: false,
    voice: { piper: false, fish: false, groq: false } });
  assert.match(text, /Настройка Orbit/);
  assert.match(text, /\/onboarding — начните настройку/);
});

test('voice client uses Russian recognition, voices and statuses', { skip }, async () => {
  const { speech } = await import('../../src/miniapp/web/voice.js');
  const listeners = [], states = [], spoken = [];
  class Recognition { start() { listeners.push(this); } abort() { this.onend?.(); } }
  const synth = {
    getVoices: () => [{ lang: 'en-US' }, { lang: 'ru-RU', name: 'one' }, { lang: 'ru-RU', name: 'two' }],
    speak(line) { spoken.push(line); }, cancel() {},
  };
  const voice = speech({ webkitSpeechRecognition: Recognition, speechSynthesis: synth,
    SpeechSynthesisUtterance: class { constructor(text) { this.text = text; } } }, () => {}, text => states.push(text));
  voice.start();
  assert.equal(listeners[0].lang, 'ru-RU');
  voice.say('Привет', 0);
  assert.equal(spoken[0].voice.name, 'one');
  assert.equal(spoken[0].lang, 'ru-RU');
  assert.ok(states.some(text => /^Говорю/.test(text)), states.join('|'));
});
