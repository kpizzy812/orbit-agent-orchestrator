// Helpers for treating a burst of Telegram messages (forwards, files, a comment next to them) as a single agent request.
import { t } from '../i18n.mjs';
export const BATCH_IDLE_MS = 2500;
// Files forwarded without the author's name, or re-sent, carry neither a forward mark nor an album id: only their
// arrival together tells that they are one request.
export const FILES_IDLE_MS = 1000;
// A comment to files arrives as a text of its own just before them (40-115 ms in the journal).
export const TEXT_HOLD_MS = 300;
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

/** items: [{ forwarded, sender, text, attached }] in chronological order; `attached` holds files the user sent himself. */
export function buildBatchPrompt(items) {
  const shown = items.filter((i) => i.forwarded || i.attached);
  const worded = items.filter((i) => !i.forwarded && i.text);
  const instruction = worded.map((i) => i.text).join('\n').trim();
  if (!shown.length) return { prompt: instruction, count: 0, instruction };
  const blocks = shown.map((i, n) => (i.forwarded
    ? `[${n + 1}] ${t('Forwarded from {sender}:', { sender: i.sender })}\n${i.text || t('(no text)')}`
    // With several captions the agent must know which file each of them is about.
    : `[${n + 1}] ${i.attached}${i.text && worded.length > 1 ? `\n${t('Message caption: {caption}', { caption: i.text })}` : ''}`));
  const head = shown.some((i) => i.forwarded)
    ? t('The user forwarded a batch of {count} messages. This is ONE request; the messages are in chronological order:', { count: shown.length })
    : t('The user sent {count} attachments together. This is ONE request; they are in chronological order:', { count: shown.length });
  const tail = instruction
    ? `${t("The user's request for this batch:")}\n${instruction}`
    : t('Study the whole batch (including attachments at the given paths) and briefly say what is in it and how you can help.');
  return { prompt: [head, '', blocks.join('\n\n'), '', tail].join('\n'), count: shown.length, instruction };
}
