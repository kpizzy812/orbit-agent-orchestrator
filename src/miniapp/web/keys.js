import { t } from './i18n.js';

const tg = window.Telegram?.WebApp;
const notice = document.getElementById('notice');
const refresh = document.getElementById('refresh');
const close = document.getElementById('close');
const fields = {
  VAST_API_KEY: {
    form: document.getElementById('form-vast'),
    input: document.getElementById('input-vast'),
    status: document.getElementById('status-vast'),
    save: document.getElementById('save-vast'),
    clear: document.getElementById('clear-vast'),
  },
  HF_TOKEN: {
    form: document.getElementById('form-hf'),
    input: document.getElementById('input-hf'),
    status: document.getElementById('status-hf'),
    save: document.getElementById('save-hf'),
    clear: document.getElementById('clear-hf'),
  },
};

function clearInputs() {
  for (const f of Object.values(fields)) f.input.value = '';
}

function setBusy(busy) {
  refresh.disabled = busy;
  for (const f of Object.values(fields)) {
    f.input.disabled = busy;
    f.save.disabled = busy;
    f.clear.disabled = busy;
  }
}

function renderStatus(st) {
  if (!st || !st.readable) {
    fields.VAST_API_KEY.status.textContent = t('Storage unreadable');
    fields.HF_TOKEN.status.textContent = t('Storage unreadable');
    fields.VAST_API_KEY.clear.hidden = true;
    fields.HF_TOKEN.clear.hidden = true;
    return;
  }
  fields.VAST_API_KEY.status.textContent = st.vast ? t('Configured') : t('Not configured');
  fields.HF_TOKEN.status.textContent = st.hf ? t('Configured') : t('Not configured');
  fields.VAST_API_KEY.clear.hidden = !st.vast;
  fields.HF_TOKEN.clear.hidden = !st.hf;
}

async function request(method, body) {
  if (!tg?.initData) {
    notice.textContent = t('Open this form from Settings in your private chat with the bot.');
    return null;
  }
  const init = {
    method,
    headers: { authorization: `tma ${tg.initData}` },
    cache: 'no-store',
    redirect: 'error',
  };
  if (body) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const response = await fetch('/api/private/keys', init);
  const data = await response.json().catch(() => ({}));
  if (response.status === 401 || response.status === 403) {
    notice.textContent = t('Access denied. Open this form from the owner private chat with the bot.');
    return null;
  }
  if (!response.ok) throw new Error(data.error || 'error');
  return data;
}

async function load() {
  setBusy(true);
  try {
    const st = await request('GET');
    if (st) {
      renderStatus(st);
      notice.textContent = st.readable ? '' : t('Could not read the protected key file on the server.');
    }
  } catch {
    notice.textContent = t('Could not load key status.');
  } finally {
    setBusy(false);
  }
}

async function submitKey(key, action) {
  const f = fields[key];
  const value = action === 'set' ? f.input.value.trim() : undefined;
  clearInputs();
  if (action === 'set' && !value) {
    notice.textContent = t('Enter a key before saving.');
    return;
  }
  setBusy(true);
  try {
    const res = await request('POST', action === 'set' ? { key, action, value } : { key, action });
    if (res?.status) {
      renderStatus(res.status);
      notice.textContent = action === 'set'
        ? (res.status.vastRunning ? t('Saved. The updated key takes effect on the next Vast start.') : t('Saved to protected storage.'))
        : t('Key removed from protected storage.');
    }
  } catch (err) {
    notice.textContent = err?.message === 'invalid_format'
      ? t('Invalid key format. Use a single line of 8–512 ASCII characters without spaces or slashes.')
      : t('Could not update protected storage.');
  } finally {
    clearInputs();
    setBusy(false);
  }
}

for (const [key, f] of Object.entries(fields)) {
  f.form.addEventListener('submit', (e) => {
    e.preventDefault();
    submitKey(key, 'set');
  });
  f.clear.addEventListener('click', () => submitKey(key, 'clear'));
}

window.addEventListener('pagehide', clearInputs);
document.addEventListener('visibilitychange', () => { if (document.hidden) clearInputs(); });

tg?.ready?.();
if (tg?.close) {
  close.hidden = false;
  close.onclick = () => { clearInputs(); tg.close(); };
}
refresh.onclick = load;
load();
