// Agent output only. Never route microphone tracks or UI sounds through this graph.
const key = 'voice.volume';
const listeners = new Set();
const valid = n => Number.isFinite(n) && n >= 0 && n <= 150;
let level = 100;
try {
  const saved = JSON.parse(globalThis.localStorage.getItem(key));
  if (valid(saved)) level = saved;
} catch { /* private WebView */ }

export const volume = () => level;
export function setVolume(value) {
  if (!valid(value) || value === level) return;
  level = value;
  try { globalThis.localStorage.setItem(key, String(level)); } catch { /* session only */ }
  for (const update of listeners) update(level);
}
function subscribe(update) {
  listeners.add(update);
  return () => listeners.delete(update);
}

// WaveShaper clamps its input to [-1,1]. Leave 1.5x headroom going in, then
// restore it with a soft knee near full scale. Unity and below bypass it entirely.
const curve = Float32Array.from({ length:4097 }, (_, i) => {
  const x = (i / 2048 - 1) * 1.5;
  return Math.abs(x) <= .85 ? x : Math.sign(x) * (.85 + .15 * Math.tanh((Math.abs(x) - .85) / .15));
});

export function voiceGain(context, destination = context.destination) {
  const input = context.createGain(), limiter = context.createWaveShaper();
  limiter.curve = curve;
  const headroom = context.createGain();
  headroom.gain.value = 1 / 1.5;
  headroom.connect(limiter);
  limiter.connect(destination);
  let boosted;
  function update(n) {
    const boost = n > 100;
    if (boosted !== boost) {
      input.disconnect();
      input.connect(boost ? headroom : destination);
      boosted = boost;
    }
    if (n === 0 || (!boost && input.gain.value > 1)) {
      input.gain.cancelScheduledValues(context.currentTime);
      input.gain.setValueAtTime(n / 100, context.currentTime);
    } else input.gain.setTargetAtTime(n / 100, context.currentTime, .004);
  }
  input.gain.value = level / 100;
  update(level);
  const unsubscribe = subscribe(update);
  return { input, dispose() { unsubscribe(); input.disconnect(); limiter.disconnect(); } };
}

// Create during the user gesture, before signalling, fetching or asking for mic access.
export function voiceOutput(browser) {
  const Context = browser.AudioContext || browser.webkitAudioContext;
  if (!Context) return null;
  let context, gain;
  try {
    context = new Context();
    gain = voiceGain(context);
  } catch { context?.close?.().catch(() => {}); return null; }
  const doc = browser.document;
  function resume() {
    if (!doc?.hidden && ['suspended','interrupted'].includes(context.state)) context.resume().catch(() => {});
  }
  context.onstatechange = resume;
  const events = ['visibilitychange','pointerdown','keydown','touchend'];
  for (const event of events) doc?.addEventListener(event, resume, true);
  resume();
  return {
    context, input:gain.input, resume,
    close() {
      for (const event of events) doc?.removeEventListener(event, resume, true);
      context.onstatechange = null;
      gain.dispose();
      context.close().catch(() => {});
    },
  };
}

// Both RTC clients need a playing media element for remote audio delivery in
// Chromium. Mute that path when Web Audio owns output, so it never plays twice.
export function remoteVoice(browser) {
  const audio = new browser.Audio();
  const output = voiceOutput(browser);
  let source;
  function update(n) {
    const routed = source && output.context.state === 'running';
    audio.muted = !!routed || n === 0;
    if (!routed) audio.volume = Math.min(1, n / 100);
  }
  // If iOS suspends Web Audio on route changes keep the native path available
  // until the context is running again. Never change the system audio session.
  const sync = () => update(level);
  output?.context.addEventListener('statechange', sync);
  const unsubscribe = subscribe(update);
  return {
    play(stream) {
      source?.disconnect();
      source = null;
      if (output) {
        try {
          output.resume();
          source = output.context.createMediaStreamSource(stream);
          source.connect(output.input);
        } catch { source = null; } // Older WebViews: retain native playback.
      }
      update(level);
      audio.autoplay = true;
      audio.srcObject = stream;
      return audio.play();
    },
    close() {
      unsubscribe();
      output?.context.removeEventListener('statechange', sync);
      source?.disconnect();
      audio.pause();
      audio.srcObject = null;
      output?.close();
    },
  };
}
