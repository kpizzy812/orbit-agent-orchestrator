import { t } from '../i18n.mjs';

// Telegram accepts web_app buttons only in private chats. A group can use
// startapp if BotFather has a Main Mini App (or a named Direct Link Mini App).
export function voiceLink({ url, owner, chatId, bot, shortName }) {
  if (!url) return null;
  const text = t('🎙 Speak');
  if (chatId === owner) {
    const link = new URL(url);
    link.searchParams.set('voice', '1');
    // Avoid reusing the pre-hashing HTML already cached for ?voice=1.
    link.searchParams.set('entry', 'voice-v2');
    return { text, web_app:{ url:link.href } };
  }
  if (!/^[\w]{5,32}$/.test(bot?.username || '')) return { text:t('🎙 Call in private chat'), callback_data:'voice_private' };
  const base = `https://t.me/${bot.username}`;
  if (/^[\w]{3,30}$/.test(shortName || '')) return { text, url:`${base}/${shortName}?startapp=voice&mode=compact` };
  if (bot.has_main_web_app) return { text, url:`${base}?startapp=voice&mode=compact` };
  return { text:t('🎙 Speak · in private chat'), url:`${base}?start=voice` };
}
