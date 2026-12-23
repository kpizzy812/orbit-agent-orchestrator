// Delivery of an approval card's final state. A decided card must never keep its Confirm/Reject buttons:
// the edit is retried (honouring Telegram's retry_after), and if the text cannot be replaced the keyboard
// is removed on its own. Every failure is logged — previously it was swallowed by Promise.allSettled/catch.
const NOT_MODIFIED = /message is not modified/i;
// Retrying these cannot help: the message is gone or this bot may not edit it.
const PERMANENT = /message to edit not found|message can't be edited|message_id_invalid|chat not found|not enough rights|bot was kicked|not a member/i;
const MAX_WAIT_MS = 60000;

const reasonOf = error => String(error?.message || error || 'unknown').replace(/\s+/g, ' ').slice(0, 200);

function waitMs(error, attempt, base) {
  const after = Number(error?.tgData?.parameters?.retry_after);
  if (after > 0) return Math.min(after * 1000 + 250, MAX_WAIT_MS);
  return Math.min(base * 2 ** attempt, MAX_WAIT_MS);
}

async function attempt(step, call, { attempts, baseMs, sleep, log, tag }) {
  for (let i = 0; i < attempts; i++) {
    try {
      await call();
      return true;
    } catch (error) {
      const reason = reasonOf(error);
      if (NOT_MODIFIED.test(reason)) return true; // already shows exactly this state
      log({ event: 'orchestra.approval.card', ...tag, step, attempt: i + 1, error: reason });
      if (PERMANENT.test(reason)) return false;
      if (i < attempts - 1) await sleep(waitMs(error, i, baseMs));
    }
  }
  return false;
}

// edit(): replaces text and keyboard; strip(): removes the keyboard only (editMessageReplyMarkup).
// Resolves to 'edited' | 'stripped' | 'failed'; never throws.
export async function deliverCard({ edit, strip = null, attempts = 3, baseMs = 1500,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), log = entry => console.error(JSON.stringify(entry)), tag = {} }) {
  const opts = { attempts, baseMs, sleep, log, tag };
  if (await attempt('edit', edit, opts)) return 'edited';
  if (strip && await attempt('strip', strip, opts)) return 'stripped';
  log({ event: 'orchestra.approval.card', ...tag, step: 'gave_up' });
  return 'failed';
}
