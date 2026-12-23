// Voice setup in Telegram: the /settings -> Voice screen, the notice for a voice message nobody can recognize and the
// check-save-apply step for a pasted key. The one-time input itself (deleting the message, timeout, restart guard) is
// shared with the other keys: src/private/secret-input.mjs.
import { t } from '../i18n.mjs';
import { VOICE_KEY_BY_SHORT, VOICE_KEY_NAMES, VOICE_SHORT_BY_KEY, checkFish, checkSttKey, extractVoiceValue, hasKeyLikeText, isBareGroqKey } from './voice-keys.mjs';

export const GROQ_KEYS_URL = 'https://console.groq.com/keys';
export const FISH_KEYS_URL = 'https://fish.audio/app/api-keys';
export const VOICE_INPUT_TIMEOUT_MS = 10 * 60_000; // enough to sign up with the provider and create a key

const rows = (...list) => ({ inline_keyboard: list.filter(row => row?.length) });

export function createVoiceSetup({ store, apply = () => {}, env = {}, fetcher = fetch, hasFfmpeg = () => true, hasLocalVoice = () => false, timeoutMs = VOICE_INPUT_TIMEOUT_MS }) {
  const label = (key) => key === 'STT_API_KEY' ? t('Groq key') : key === 'FISH_API_KEY' ? t('Fish Audio key') : t('Fish voice ID');
  const provider = (key) => key === 'STT_API_KEY' ? 'Groq' : 'Fish Audio';
  const on = (source) => source === 'env' ? t('✅ on (key from the server settings)') : source ? t('✅ on') : t('⚪ off');

  function statusLines() {
    const st = store.status();
    if (!st.readable) return [t('⚠️ The voice key file is unreadable ({code}). Check file permissions on the server.', { code: st.errorCode })];
    return [
      t('• Understands voice messages (Groq): {state}', { state: on(st.stt) }),
      t('• Answers by voice (Fish Audio): {state}', { state: on(st.fish) }),
      ...(hasLocalVoice() ? [t('• Local voice on the server (Piper): ✅ on')] : []),
    ];
  }

  function menu({ waiting = '', guard = false } = {}) {
    const st = store.status();
    const text = [
      t('🎙 <b>Voice</b>'), '', ...statusLines(), '',
      ...(st.stt ? [] : [t('To let the bot understand voice messages: open Groq, sign in, create a free API key and paste it here.'), '']),
      ...(st.fish ? [] : [t('Voice answers are optional and need a Fish Audio key.'), '']),
      t('Voice messages are sent to Groq, texts to be spoken to Fish Audio. Keys stay on this server; the message with a key is deleted.'),
      ...(st.fish && !hasFfmpeg() ? ['', t('⚠️ ffmpeg is not installed on the server: voice answers and recordings over about 2 minutes will not work without it.')] : []),
      ...(waiting ? ['', t('⏳ Waiting for: {label}', { label: label(waiting) })] : []),
    ].join('\n');
    return { text, reply_markup: rows(
      [{ text: t('🔗 Get a free Groq key'), url: GROQ_KEYS_URL }],
      [{ text: st.stt ? t('🔄 Replace the Groq key') : t('➕ Paste the Groq key'), callback_data: 'settings:voice:set:stt' },
        ...(st.stt === 'bot' ? [{ text: t('🗑 Remove'), callback_data: 'settings:voice:del:stt' }] : [])],
      [{ text: t('🔗 Get a Fish Audio key'), url: FISH_KEYS_URL }],
      [{ text: st.fish ? t('🔄 Replace the Fish Audio key') : t('➕ Paste the Fish Audio key'), callback_data: 'settings:voice:set:fish' },
        ...(st.fish === 'bot' ? [{ text: t('🗑 Remove'), callback_data: 'settings:voice:del:fish' }] : [])],
      st.fish && [{ text: t('🗣 Choose a Fish voice'), callback_data: 'settings:voice:set:id' },
        ...(st.voice === 'bot' ? [{ text: t('↩️ Default voice'), callback_data: 'settings:voice:del:id' }] : [])],
      waiting && [{ text: t('❌ Cancel'), callback_data: 'settings:voice:cancel' }],
      guard && [{ text: t('✅ Resume normal chat'), callback_data: 'settings:voice:resume' }],
      [{ text: t('⬅️ Settings'), callback_data: 'settings:menu' }, { text: t('⬅️ Menu'), callback_data: 'menu' }],
    ) };
  }

  function prompt(key) {
    const steps = key === 'STT_API_KEY' ? [
      t('1. Open {url} and sign in (it is free).', { url: GROQ_KEYS_URL }),
      t('2. Tap "Create API Key" and copy the key. It starts with gsk_.'),
      t('3. Send it here as a normal message.'),
    ] : key === 'FISH_API_KEY' ? [
      t('1. Open {url} and sign in.', { url: FISH_KEYS_URL }),
      t('2. Tap "Create API Key" and copy the key.'),
      t('3. Send it here as a normal message.'),
    ] : [t('Open the page of a voice on fish.audio and send its link here (or the 32-character ID from the link).')];
    return {
      text: [`🎙 <b>${label(key)}</b>`, '', ...steps, '',
        t('The bot deletes the message right away, checks the key and turns voice on. It waits {minutes} min; you can keep chatting meanwhile.', { minutes: Math.max(1, Math.round(timeoutMs / 60_000)) })].join('\n'),
      reply_markup: rows(
        key !== 'FISH_VOICE_ID' && [{ text: key === 'STT_API_KEY' ? t('🔗 Get a free Groq key') : t('🔗 Get a Fish Audio key'), url: key === 'STT_API_KEY' ? GROQ_KEYS_URL : FISH_KEYS_URL }],
        [{ text: t('❌ Cancel'), callback_data: 'settings:voice:cancel' }]),
    };
  }

  const failure = (key, code) => ({
    rejected: t('{provider} did not accept this key. Copy the whole key and try again.', { provider: provider(key) }),
    forbidden: t('{provider} refused access: the key has no permission for speech, or the service is not available from this server.', { provider: provider(key) }),
    no_funds: t('The key is valid, but the {provider} account has no credit for speech.', { provider: provider(key) }),
    no_model: t('{provider} does not have the configured speech model for this key.', { provider: provider(key) }),
    bad_request: key === 'STT_API_KEY' ? t('{provider} did not accept the test request. Try again later.', { provider: provider(key) })
      : t('Fish Audio did not find this voice. Check the link, or return to the default voice.'),
  })[code] || t('Could not reach {provider} from the server. Try again in a minute.', { provider: provider(key) });

  // Checks the value with a real request, saves it and turns the feature on. The value never appears in the result.
  async function save(key, raw) {
    const value = extractVoiceValue(key, raw);
    if (!value) return { ok: false, code: 'invalid_format', text: t('❌ This does not look like a key: {label}. Send only the key itself.', { label: label(key) }) };
    const check = key === 'STT_API_KEY' ? await checkSttKey(value, { fetcher, model: env.STT_MODEL })
      : await checkFish({ fetcher, model: env.FISH_MODEL, key: key === 'FISH_API_KEY' ? value : store.get('FISH_API_KEY'), voiceId: key === 'FISH_VOICE_ID' ? value : store.get('FISH_VOICE_ID') });
    if (!check.ok) return { ok: false, code: check.code, text: `❌ ${failure(key, check.code)} ${t('Nothing was saved.')}` };
    try { store.set(key, value); }
    catch (err) { return { ok: false, code: err?.code || 'EIO', text: t('❌ Could not save the key on the server ({code}).', { code: err?.code || 'EIO' }) }; }
    apply();
    return { ok: true, text: key === 'STT_API_KEY' ? t('✅ The key works. Send a voice message: the bot understands them now.')
      : key === 'FISH_API_KEY' ? t('✅ The key works. Replies now have a 🔊 Listen button; /voice turns on voice answers.')
        : t('✅ The voice works and is selected.') };
  }

  function remove(key) {
    if (key === 'FISH_API_KEY') store.clear('FISH_VOICE_ID'); // a private voice belongs to that account
    store.clear(key);
    apply();
  }

  // Sent instead of the silent failure. chatUrl: the private chat with the bot, for a voice message sent in a group.
  function notice({ privateChat, chatUrl = '', rejected = false, batch = false }) {
    const text = [
      rejected ? t('🎤 Got your voice message, but Groq rejected the saved key, so it was not recognized.')
        : batch ? t('🎤 There are voice messages here, but speech recognition is not set up, so the agent gets them without text.')
          : t('🎤 Got your voice message, but speech recognition is not set up yet, so I could not understand it.'),
      '',
      t('It takes a minute: get a free Groq key ({url}) and paste it in the voice settings. Then send the voice message again.', { url: GROQ_KEYS_URL }),
      ...(privateChat ? [] : ['', t('Keys are accepted only in the private chat with the bot: /settings → Voice.')]),
    ].join('\n');
    return { text, reply_markup: rows(
      [{ text: t('🔗 Get a free Groq key'), url: GROQ_KEYS_URL }],
      privateChat ? [{ text: t('🎙 Set up voice'), callback_data: 'settings:voice:set:stt' }]
        : chatUrl && [{ text: t('🎙 Set up voice'), url: chatUrl }],
    ) };
  }

  return {
    timeoutMs, label, menu, prompt, save, remove, notice, statusLines,
    key: (name) => VOICE_KEY_NAMES.includes(name) ? name : VOICE_KEY_BY_SHORT[name] || null,
    short: (key) => VOICE_SHORT_BY_KEY[key],
    // While recognition is off, a lone Groq key can only be meant for the bot: never let it reach an agent.
    unasked: (msg) => !store.get('STT_API_KEY') && isBareGroqKey(msg?.text) ? 'STT_API_KEY' : null,
    captures: (msg) => hasKeyLikeText(msg?.text) || hasKeyLikeText(msg?.caption),
  };
}
