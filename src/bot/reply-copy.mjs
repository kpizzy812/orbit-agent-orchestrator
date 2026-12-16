// "Copy" button under bot replies. Telegram's copy_text accepts at most 256 characters, so a
// reply that fits is copied whole by the tap itself; a longer one gets a callback button that makes
// the bot resend the full text as a tap-to-copy code block (or a file when it is too big for one message).
import { t } from '../i18n.mjs';

export const COPY_TEXT_LIMIT = 256;
export const COPY_CODE_LIMIT = 3600;
const LABEL = () => t('📋 Copy');

export function createCopyStore({ max = 300 } = {}) {
  const texts = new Map(); // token -> full text, oldest first
  let seq = 0;
  const salt = Math.random().toString(36).slice(2, 6);
  return {
    // Button for the full reply text, or null when there is nothing to copy.
    button(text) {
      const full = String(text ?? '').trim();
      if (!full) return null;
      if (full.length <= COPY_TEXT_LIMIT) return { text: LABEL(), copy_text: { text: full } };
      const token = `${salt}${(seq++).toString(36)}`;
      texts.set(token, full);
      while (texts.size > max) texts.delete(texts.keys().next().value);
      return { text: LABEL(), callback_data: `cp:${token}` };
    },
    // Appends the copy button as its own last row, leaving existing rows (approvals, stop, ...) untouched.
    withCopy(markup, text) {
      const btn = this.button(text);
      if (!btn) return markup;
      return { ...(markup || {}), inline_keyboard: [...(markup?.inline_keyboard || []), [btn]] };
    },
    get: (data) => texts.get(String(data).replace(/^cp:/, '')) ?? null,
  };
}
