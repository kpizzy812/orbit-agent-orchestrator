import { uploadFile } from './attach.js';
import { mountVoice } from './voice.js';
import { t } from './i18n.js';

// Opened in the phone's browser, outside Telegram: follow the phone's theme.
if (matchMedia('(prefers-color-scheme: light)').matches) document.documentElement.dataset.theme = 'light';
const notice = document.getElementById('notice');
let call, token;
function expire() {
  call?.dispose();
  token = null;
  notice.hidden = false;
  notice.textContent = t('The link or session has expired. Open the call again from the Mini App.');
}
async function api(path, body, {upload, stream, signal, audio:playback, keepalive=false} = {}) {
  if (!token) throw Error(t('Session ended'));
  if (upload) return uploadFile(body, upload, `Voice ${token}`, t);
  const audio = body instanceof Blob;
  const res = await fetch(path, {
    method:body === undefined ? 'GET' : 'POST', signal, keepalive, redirect:'error', credentials:'omit',
    headers:{authorization:`Voice ${token}`, 'content-type':audio ? body.type : 'application/json'},
    body:audio ? body : JSON.stringify(body),
  });
  if (res.status === 401) expire();
  if (playback && res.ok) return res.arrayBuffer();
  if (playback) throw Object.assign(Error(), { replayMessage:(await res.json()).error });
  if (!res.ok) throw Error(t('Voice session error'));
  return stream ? res.body : res.json();
}
async function enter() {
  const ticket = location.hash.slice(1);
  history.replaceState(null, '', location.pathname);
  if (!/^[\w-]{43}$/.test(ticket)) return expire();
  const response = await fetch('/api/orchestra/exchange', {method:'POST', redirect:'error', credentials:'omit', headers:{authorization:`Ticket ${ticket}`}});
  if (!response.ok) return expire();
  token = (await response.json()).token;
  notice.hidden = true;
  call = mountVoice(document.getElementById('call'), api, 'orchestrator', null);
  setTimeout(expire, 3600000);
  window.addEventListener('pagehide', expire, {once:true});
}
enter().catch(expire);
