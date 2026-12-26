import { t } from './i18n.js';

// One permission request per conversation. Rotate short self-contained recordings
// on silence, not the MediaStream (Android WebView asks again for a new stream).
export function microphone(browser, api, receive, interrupt, status, fail, playback = () => '', pause = fail, ready = () => {}, silenceMs = () => 1500, nothing = () => status(t('Nothing recognized · repeat'))) {
  const Recorder = browser.MediaRecorder;
  const Context = browser.AudioContext || browser.webkitAudioContext;
  const devices = browser.navigator?.mediaDevices;
  let stream, context, timer, rec, stopped = false, closing = false, busy = false, heard = false;
  let picking = false, checkTrack;
  const pending = [];
  let failures = 0;
  const controller = new AbortController();
  async function transcribe() {
    busy = true;
    try {
      while (!stopped && pending.length) {
        const { blob, echo, more, release, chain, cont } = pending[0];
        let text = '', lost = false;
        // A release only ends a held continuation; it carries no audio.
        if (!release) {
          try { ({ text } = await api('/api/orchestra/stt', blob, { signal:controller.signal })); }
          catch (e) {
            // Inside a split utterance a failed or empty part is a gap, never an excuse to send the rest.
            // A single failed upload skips that phrase; only repeated failures end the call.
            if (stopped || (!chain && ++failures >= 3)) throw e;
            lost = chain;
            if (!chain) { text = ''; status(t('Could not recognize · repeat')); }
          }
          if (text) failures = 0;
        }
        if (stopped) return;
        pending.shift();
        if (!release && chain && !String(text || '').trim()) lost = true;
        if (text) heard = true;
        else if (closing && !release && !chain) nothing();
        if (text || release || lost) receive(text || '', echo, more === true, lost, cont === true);
      }
      if (!stopped && !closing && !playback()) status(t('Listening…'));
    } catch (e) { if (!stopped) fail(e.message || t('Recognition error')); }
    finally { busy = false; }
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
      const capture = devices.getUserMedia({ audio:{ echoCancellation:true, noiseSuppression:true, autoGainControl:true, channelCount:1 } });
      stream = await capture;
      if (stopped) return release(stream);
      if (!await unlocked) throw Error('Audio unavailable');
      if (stopped) return;
      const analyser = context.createAnalyser();
      analyser.fftSize = 2048;
      context.createMediaStreamSource(stream).connect(analyser);
      const samples = new Float32Array(analyser.fftSize);
      const mimeType = ['audio/webm;codecs=opus','audio/mp4','audio/ogg;codecs=opus'].find(m => Recorder.isTypeSupported?.(m));
      rec = new Recorder(stream, { ...(mimeType ? { mimeType } : {}), audioBitsPerSecond:64000 });
      let chunks, since, lastVoice, count, voiced, echo, cut = false, held = false;
      function begin() {
        if (stopped || closing) return;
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
            // Overloaded: drop this phrase but keep recording.
            if (pending.length >= 6) status(t('Recognition cannot keep up · repeat the phrase'));
            else pending.push({ blob, echo, more, chain:more || held, cont:held });
          } else if (held) pending.push({ release:true, echo:'' });
          else if (closing && voiced > 0) nothing(); // something was heard but too little to recognise
          // The part ended by the length limit is held until the continuation (or its absence) is known.
          if (submit || held) held = more;
          cut = false;
          // Restart capture before uploading. Serialize STT to preserve speech order.
          if (!closing) begin();
          if ((submit || pending.at(-1)?.release) && pending.length === 1 && !busy) transcribe();
        } catch { if (!stopped) fail(t('Recording error')); }
      };
      const track = stream.getAudioTracks()[0];
      const interrupted = () => { if (!stopped) pause(t('Microphone paused')); };
      // Reply playback briefly mutes the track / suspends the context on mobile
      // WebViews. Give it a moment to recover before pausing the dialog.
      let grace;
      const settle = () => {
        clearTimeout(grace);
        if (stopped) return;
        if (picking) return;
        if (context.state === 'suspended' || context.state === 'interrupted') context.resume().catch(() => {});
        grace = setTimeout(() => {
          if (stopped || picking) return;
          if (track.readyState === 'ended' || track.muted || (context.state && context.state !== 'running')) interrupted();
        }, playback() ? 2500 : 800);
      };
      checkTrack = () => {
        if (track.muted || (context.state && context.state !== 'running')) settle();
      };
      track.onended = interrupted;
      track.onmute = settle;
      track.onunmute = () => clearTimeout(grace);
      context.onstatechange = () => { if (context.state === 'running') clearTimeout(grace); else settle(); };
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
        // Once the phrase has started, a softer level and a single tick keep it alive:
        // short pauses and quiet words must not start the end-of-speech countdown.
        const speaking = lastVoice > 0;
        if (power / samples.length > (speaking ? .008 : guard ? .032 : .018) ** 2) {
          if (++count >= (speaking ? 1 : guard ? 4 : 3)) {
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
  // Graceful stop for "microphone off": cut the phrase being spoken, let it (and anything already queued)
  // reach recognition and `receive`, then release the devices. abort() is for a hang-up and drops everything.
  async function finish(timeoutMs = 15000) {
    if (stopped || closing) return;
    closing = true;
    clearInterval(timer);
    if (rec?.state === 'recording') rec.stop();
    const deadline = Date.now() + timeoutMs;
    // onstop is asynchronous: wait for the recorder, then for the serialized recognition queue.
    while (!stopped && (rec?.state === 'recording' || busy || pending.length) && Date.now() < deadline) await new Promise(r => setTimeout(r, 25));
    abort();
  }
  // Mobile pickers may temporarily suspend Web Audio. Keep the stream and retry on return.
  function filePicker(open) {
    picking = open;
    if (!open && !stopped) checkTrack?.();
  }
  return { finish, filePicker, supported:!!(Recorder && Context && devices?.getUserMedia), start, abort };
}
