import { voiceOutput } from './volume.js';
import { speechText } from './speech.js';
import { t } from './i18n.js';

// One player for the entire WebView, including a minimized conversation.
let active;
export function stopReplay() {
  const job = active;
  if (!job) return;
  active = null;
  job.observer.disconnect();
  job.controller.abort();
  job.output?.close();
  job.reset();
  job.release?.();
}

// Clean before splitting: a fence, URL or secret may cross a chunk boundary.
function* chunks(text) {
  while (text.length > 1200) {
    const split = text.lastIndexOf(' ', 1200);
    let end = split > 600 ? split : 1200;
    if (/[\uD800-\uDBFF]/.test(text[end - 1])) end--;
    yield text.slice(0, end);
    text = text.slice(end).trimStart();
  }
  if (text) yield text;
}

export function replayButton(api, getText, options) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'replay';
  button.innerHTML = '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M6 5a1 1 0 0 1 1.5-.9l12 7a1 1 0 0 1 0 1.8l-12 7A1 1 0 0 1 6 19Z"/><rect x="5" y="5" width="14" height="14" rx="3"/></svg><span></span>';
  function display(state = '') {
    button.dataset.state = state;
    button.title = state ? t('Stop') : t('Listen again');
    button.setAttribute('aria-label', button.title);
    button.lastChild.textContent = state === 'loading' ? t('Synthesizing…') : state ? t('Stop') : '';
  }
  display();
  button.onclick = async () => {
    const same = active?.button === button;
    stopReplay();
    if (same) return;
    const { voice, rate, hold, error } = options();
    const text = speechText(getText());
    if (!text) return error(t('No text to speak'));
    if (text.length > 12000) return error(t('Speech is limited to 12,000 characters'));
    const controller = new AbortController();
    const observer = new MutationObserver(() => { if (!button.isConnected && active?.button === button) stopReplay(); });
    const job = active = { button, controller, observer, reset:display };
    try {
      // Unlock output during the tap, before awaiting the authenticated fetch (iOS).
      job.output = voiceOutput(window);
      const { context, input } = job.output;
      observer.observe(document.body, { childList:true, subtree:true });
      job.release = hold?.();
      for (const part of chunks(text)) {
        display('loading');
        const [, bytes] = await Promise.all([context.resume(), api('/api/orchestra/replay',
          { voice, text:part }, { signal:controller.signal, audio:true })]);
        if (active !== job) return;
        const buffer = await context.decodeAudioData(bytes);
        if (active !== job) return;
        const source = context.createBufferSource();
        source.buffer = buffer;
        source.playbackRate.value = rate || 1;
        source.connect(input);
        display('playing');
        await new Promise(resolve => {
          source.onended = resolve;
          controller.signal.addEventListener('abort', resolve, { once:true });
          source.start();
        });
        if (active !== job) return;
      }
    } catch (e) {
      if (active === job) error(e.replayMessage || t('Could not play the message'));
    } finally { if (active === job) stopReplay(); }
  };
  return button;
}
