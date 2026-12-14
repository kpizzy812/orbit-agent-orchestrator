// Helpers for treating a burst of forwarded Telegram messages as a single agent request.
import { t } from '../i18n.mjs';
export const BATCH_IDLE_MS = 2500;
export const BATCH_MAX_MESSAGES = 60;

export function isForwarded(m) {
  return Boolean(m && (m.forward_origin || m.forward_date || m.forward_from || m.forward_sender_name || m.forward_from_chat));
}

export function forwardSender(m) {
  const o = m.forward_origin;
  let name = '';
  if (o) {
    if (o.type === 'user') name = [o.sender_user?.first_name, o.sender_user?.last_name].filter(Boolean).join(' ');
    else if (o.type === 'hidden_user') name = o.sender_user_name;
    else if (o.type === 'chat') name = o.sender_chat?.title;
    else if (o.type === 'channel') name = o.chat?.title;
  } else {
    name = m.forward_sender_name || [m.forward_from?.first_name, m.forward_from?.last_name].filter(Boolean).join(' ') || m.forward_from_chat?.title;
  }
  return name || t('an unknown sender');
}

/** items: [{ forwarded, sender, text }] in chronological order. */
export function buildBatchPrompt(items) {
  const fwd = items.filter((i) => i.forwarded);
  const instruction = items.filter((i) => !i.forwarded).map((i) => i.text).filter(Boolean).join('\n').trim();
  const blocks = fwd.map((i, n) => `[${n + 1}] ${t('Forwarded from {sender}:', { sender: i.sender })}\n${i.text || t('(no text)')}`);
  const head = t('The user forwarded a batch of {count} messages. This is ONE request; the messages are in chronological order:', { count: fwd.length });
  const tail = instruction
    ? `${t("The user's request for this batch:")}\n${instruction}`
    : t('Study the whole batch (including attachments at the given paths) and briefly say what is in it and how you can help.');
  return { prompt: [head, '', blocks.join('\n\n'), '', tail].join('\n'), count: fwd.length, instruction };
}
