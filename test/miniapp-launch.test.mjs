import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { voiceEntry } from '../src/miniapp/web/launch.js';

const win = (extra = {}) => ({ location:{ search:'', hash:'' }, Telegram:{ WebApp:{} }, ...extra });

test('a voice launch is recognised from the URL, the fragment, the start parameter and signed initData', () => {
  assert.equal(voiceEntry(win({ location:{ search:'?voice=1', hash:'' } })), true);
  assert.equal(voiceEntry(win({ location:{ search:'?startapp=voice', hash:'' } })), true);
  assert.equal(voiceEntry(win({ location:{ search:'', hash:'#tgWebAppStartParam=voice' } })), true);
  assert.equal(voiceEntry(win({ Telegram:{ WebApp:{ initDataUnsafe:{ start_param:'voice' } } } })), true);
  assert.equal(voiceEntry(win({ Telegram:{ WebApp:{ initData:'a=1&start_param=voice' } } })), true);
  assert.equal(voiceEntry(win()), false);
  assert.equal(voiceEntry(win({ location:{ search:'?voice=0', hash:'' } })), false);
  assert.equal(voiceEntry({}), false);
});

// The call must survive minimising: nothing in the Mini App may pause it because of visibility or activity.
const voiceSource = readFileSync(new URL('../src/miniapp/web/voice.js', import.meta.url), 'utf8');
const appSource = readFileSync(new URL('../src/miniapp/web/app.js', import.meta.url), 'utf8');

test('the call page never pauses the microphone on visibility, deactivation or pagehide', () => {
  assert.match(voiceSource, /const hidden = \(\) => false;/);
  assert.doesNotMatch(voiceSource, /addEventListener\('pagehide'/);
  assert.doesNotMatch(voiceSource, /keep-alive|background\.checked/);
  const handler = voiceSource.slice(voiceSource.indexOf('function visibility()'), voiceSource.indexOf('document.addEventListener(\'visibilitychange\''));
  assert.doesNotMatch(handler, /pause\(|stop\(/);
});

test('swipes are disabled, re-applied on viewport and activity changes, and a live call asks before closing', () => {
  assert.match(appSource, /noSwipes\(\); tg\.onEvent\('viewportChanged', noSwipes\); tg\.onEvent\('activated', noSwipes\)/);
  assert.match(appSource, /if \(!voiceEntry\(\)\) tg\.expand\(\)/);
  assert.match(voiceSource, /voice\.active \? tg\?\.enableClosingConfirmation\?\.\(\) : tg\?\.disableClosingConfirmation\?\.\(\)/);
});

test('group voice links ask Telegram for the compact (half-screen) mode', async () => {
  const { voiceLink } = await import('../src/voice/voice-link.mjs');
  const named = voiceLink({ url:'https://example.invalid/', owner:1, chatId:2, bot:{ username:'BotUsername' }, shortName:'call' });
  const main = voiceLink({ url:'https://example.invalid/', owner:1, chatId:2, bot:{ username:'BotUsername', has_main_web_app:true } });
  assert.equal(named.url, 'https://t.me/BotUsername/call?startapp=voice&mode=compact');
  assert.equal(main.url, 'https://t.me/BotUsername?startapp=voice&mode=compact');
});

test('full duplex: no "do not interrupt" switch, barge-in is always requested, the worker ignores a deaf request', () => {
  assert.doesNotMatch(voiceSource, /no-barge|noBarge/);
  assert.match(voiceSource, /barge\(\) \{ bargeEnabled = true; rtc\?\.barge\(true\); \}/);
  const worker = readFileSync(new URL('../src/voice/rtc/worker.py', import.meta.url), 'utf8');
  assert.match(worker, /self\.barge = True\n/);
  assert.doesNotMatch(worker, /self\.barge = msg\['enabled'\]/);
});
