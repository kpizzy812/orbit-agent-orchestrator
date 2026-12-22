import { t } from '../i18n.mjs';

// Opens the "Channel" section of the Mini App. A private chat can use a web_app button; a group needs a startapp link
// (BotFather Main Mini App or a named Direct Link Mini App), as for the voice call. The signed initData still decides access.
export function channelLink({ url, owner, chatId, bot, shortName }) {
  if (!url) return null;
  const text = t('📋 Feed');
  if (chatId === owner) {
    const link = new URL(url);
    link.searchParams.set('channel', '1');
    link.searchParams.set('entry', 'channel-v1');
    return { text, web_app: { url: link.href } };
  }
  if (!/^[\w]{5,32}$/.test(bot?.username || '')) return null;
  const base = `https://t.me/${bot.username}`;
  if (/^[\w]{3,30}$/.test(shortName || '')) return { text, url: `${base}/${shortName}?startapp=channel` };
  if (bot.has_main_web_app) return { text, url: `${base}?startapp=channel` };
  return null;
}
