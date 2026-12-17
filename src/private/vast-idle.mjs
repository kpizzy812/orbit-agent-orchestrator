// Stops the rented GPU after a period without work, so an idle model does not keep billing.
// Pure scheduling logic: the bot supplies how to read the session, how to tell it is busy and how to stop it.
import { t } from '../i18n.mjs';

export const DEFAULT_IDLE_MINUTES = 30;

// VAST_IDLE_MINUTES: whole minutes, 0 turns auto-stop off, anything unusable falls back to the default.
export function idleMinutes(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return DEFAULT_IDLE_MINUTES;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 && value <= 24 * 60 ? value : DEFAULT_IDLE_MINUTES;
}

export function createVastIdle({ minutes, read, activityAt, busy, stop, notify, now = Date.now,
  everyMs = 60_000, setTimer = setInterval, clearTimer = clearInterval, log = () => {} }) {
  let timer = null;
  let stopping = false;

  // The idle clock starts when the model became ready or when it last did work, whichever is later.
  function lastActive() {
    const session = read();
    return Math.max(session?.readyAt || 0, session?.startedAt || 0, activityAt() || 0);
  }
  // Minutes left before auto-stop, or null when there is nothing to count down.
  function remaining() {
    const session = read();
    if (!minutes || session?.phase !== 'ready') return null;
    if (busy()) return minutes;
    return Math.max(0, Math.ceil((lastActive() + minutes * 60_000 - now()) / 60_000));
  }
  async function check() {
    const session = read();
    if (!minutes || stopping || session?.phase !== 'ready' || busy()) return false;
    if (now() - lastActive() < minutes * 60_000) return false;
    stopping = true;
    try {
      await stop();
      await notify(session.chatId, session.threadId,
        t('⏹ Vast was stopped after {minutes} min without work, so the GPU does not bill while idle. Start it again with /vast coder.', { minutes }));
      return true;
    } catch (error) {
      log({ event: 'vast.idle_stop_failed', error: String(error?.message || error).slice(0, 200) });
      return false;
    } finally { stopping = false; }
  }
  function start() {
    if (!minutes || timer) return;
    timer = setTimer(() => { check().catch(() => {}); }, everyMs);
    timer.unref?.();
  }
  function close() { if (timer) clearTimer(timer); timer = null; }
  return { check, start, close, remaining };
}
