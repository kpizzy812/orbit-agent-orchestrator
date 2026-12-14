import { renderChecklist, validStatus } from './checklist.js';
import { t } from './i18n.js';

const tg = window.Telegram?.WebApp;
const steps = document.getElementById('steps');
const notice = document.getElementById('notice');
const refresh = document.getElementById('refresh');
const close = document.getElementById('close');

async function copy(command) {
  try {
    await navigator.clipboard.writeText(command);
    notice.textContent = t('Copied: {command}. Paste the command into the chat with the bot.', { command });
  } catch {
    notice.textContent = t('Could not copy. Type this in the chat: {command}', { command });
  }
}

async function load() {
  steps.replaceChildren();
  if (!tg?.initData) {
    notice.textContent = t('Open the setup from your private chat with the bot in Telegram.');
    return;
  }
  refresh.disabled = true;
  notice.textContent = t('Checking the setup…');
  try {
    const response = await fetch('/api/setup', {
      headers: { authorization: `tma ${tg.initData}` }, cache: 'no-store', redirect: 'error',
    });
    if (response.status === 401 || response.status === 403) {
      notice.textContent = t('No access. Open the setup again from the chat with the bot. Only the administrator issues invitations.');
      return;
    }
    if (!response.ok) throw Error();
    const status = await response.json();
    if (!validStatus(status)) throw Error();
    renderChecklist(steps, { ...status, voice: { piper: false, fish: false, groq: false } }, copy);
    notice.textContent = t('Status updated.');
  } catch {
    notice.textContent = t('Could not check the setup. Refresh the status or send /setup in the chat.');
  } finally {
    refresh.disabled = false;
  }
}

tg?.ready?.();
if (tg?.close) {
  close.hidden = false;
  close.onclick = () => tg.close();
}
refresh.onclick = load;
load();
