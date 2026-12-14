import { t } from './i18n.js';

// One permission request per conversation. Rotate short self-contained recordings
// on silence, not the MediaStream (Android WebView asks again for a new stream).
export function microphone(browser, api, receive, interrupt, status, fail, playback = () => '', pause = fail, ready = () => {}, silenceMs = () => 1500) {
  const Recorder = browser.MediaRecorder;
  const Context = browser.AudioContext || browser.webkitAudioContext;
  const devices = browser.navigator?.mediaDevices;
  let stream, context, timer, rec, stopped = false;
  const pending = [];
  const controller = new AbortController();
  async function transcribe() {
    try {
      while (!stopped && pending.length) {
        const { blob, echo, more, release, chain, cont } = pending[0];
        let text = '', lost = false;
        // A release only ends a held continuation; it carries no audio.
        if (!release) {
          try { ({ text } = await api('/api/orchestra/stt', blob, { signal:controller.signal })); }
          catch (e) {
            // Inside a split utterance a failed or empty part is a gap, never an excuse to send the rest.
            if (stopped || !chain) throw e;
            lost = true;
          }
        }
        if (stopped) return;
        pending.shift();
        if (!release && chain && !String(text || '').trim()) lost = true;
        if (text || release || lost) receive(text || '', echo, more === true, lost, cont === true);
      }
      if (!stopped && !playback()) status(t('Listening…'));
    } catch (e) { if (!stopped) fail(e.message || t('Recognition error')); }
  }
  const release = s => s?.getTracks().forEach(t => t.stop());
  function abort() {
    stopped = true;
    controller.abort();
    pending.length = 0;
    clearInterval(timer);
    if (rec?.state === 'recording') rec.stop();
    release(stream);
    context?.close().catch(() => {});
  }
  async function start() {
    try {
      context = new Context();
      const unlocked = context.resume().then(() => true, () => false);
      const capture = devices.getUserMedia({ audio:{ echoCancellation:true, noiseSuppression:true, autoGainControl:true } });
      stream = await capture;
      if (stopped) return release(stream);
      if (!await unlocked) throw Error('Audio unavailable');
      if (stopped) return;
      const analyser = context.createAnalyser();
      analyser.fftSize = 2048;
      context.createMediaStreamSource(stream).connect(analyser);
      const samples = new Float32Array(analyser.fftSize);
      const mimeType = ['audio/webm;codecs=opus','audio/mp4','audio/ogg;codecs=opus'].find(m => Recorder.isTypeSupported?.(m));
      rec = new Recorder(stream, { ...(mimeType ? { mimeType } : {}), audioBitsPerSecond:32000 });
      let chunks, since, lastVoice, count, voiced, echo, cut = false, held = false;
      function begin() {
        if (stopped) return;
        chunks = [];
        echo = '';
        since = performance.now();
        lastVoice = count = voiced = 0;
        rec.start();
        ready();
        if (!playback()) status(pending.length ? t('Listening · recognizing…') : t('Listening…'));
      }
      rec.ondataavailable = e => { if (!stopped && e.data.size) chunks.push(e.data); };
      rec.onerror = () => { if (!stopped) fail(t('Recording error')); };
      rec.onstop = () => {
        if (stopped) return;
        try {
          const blob = new Blob(chunks, { type:rec.mimeType || mimeType || 'audio/webm' });
          const submit = voiced >= 5 && blob.size >= 1000;
          const more = submit && cut;
          if (submit) {
            if (pending.length >= 6) return fail(t('Recognition cannot keep up. Please repeat.'));
            pending.push({ blob, echo, more, chain:more || held, cont:held });
          } else if (held) pending.push({ release:true, echo:'' });
          // The part ended by the length limit is held until the continuation (or its absence) is known.
          if (submit || held) held = more;
          cut = false;
          // Restart capture before uploading. Serialize STT to preserve speech order.
          begin();
          if ((submit || pending.at(-1)?.release) && pending.length === 1) transcribe();
        } catch { if (!stopped) fail(t('Recording error')); }
      };
      const track = stream.getAudioTracks()[0];
      const interrupted = () => { if (!stopped) pause(t('Microphone paused')); };
      track.onended = track.onmute = interrupted;
      context.onstatechange = () => { if (context.state !== 'running') interrupted(); };
      if (track.muted || track.readyState === 'ended' || (context.state && context.state !== 'running')) return interrupted();
      begin();
      timer = setInterval(() => {
        if (rec.state !== 'recording') return;
        const now = performance.now();
        analyser.getFloatTimeDomainData(samples);
        let power = 0;
        for (const x of samples) power += x * x;
        const playing = playback();
        const guard = playing && !lastVoice;
        if (power / samples.length > (guard ? .045 : .018) ** 2) {
          if (++count >= (guard ? 5 : 3)) {
            // Keep the playback reference until this recording's STT completes.
            if (playing && !echo.includes(playing)) echo += playing;
            if (!lastVoice) interrupt();
            lastVoice = now;
            voiced++;
          }
        } else count = 0;
        const limit = now - since > 20000 && lastVoice && now - lastVoice < silenceMs();
        if ((lastVoice && now - lastVoice >= silenceMs()) || now - since > 20000 || (!lastVoice && now - since > 3000 && !count)) {
          cut = Boolean(limit);
          rec.stop();
        }
      }, 30);
    } catch { if (!stopped) fail(t('Could not turn on the microphone. Check the Telegram permission.')); }
  }
  return { supported:!!(Recorder && Context && devices?.getUserMedia), start, abort };
}
