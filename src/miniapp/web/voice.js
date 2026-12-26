import { volume, setVolume, voiceOutput } from './volume.js';
import { composerTray, renderTray } from './attach.js';
import { icon, orb } from './orbit.js';
import { replayButton, stopReplay } from './replay.js';
import { isFishVoice, rtcClient, rtcSupported, rtcVoice } from './rtc.js';
import { microphone } from './microphone.js';
import { liveClient, liveSupported, screenShareSupported, cameraSupported } from './live.js';
import { createKaraoke } from './karaoke.js';
import { isSpeechNoise, sentenceEnd, speechText } from './speech.js';
import { t, data as i18nData } from './i18n.js';

const moderator = 'orchestrator';

// Row view for karaoke: words become spans only while a reply is being followed. The word being spoken
// glows violet, the rest of its phrase is tinted, what was already said is muted (all CSS, so it fades smoothly).
export function karaokeRow(body, scroller) {
  let text = '', words = [], frame = null, followed = true;
  const touch = () => { followed = false; };
  scroller?.addEventListener?.('wheel', touch, { passive:true });
  scroller?.addEventListener?.('touchmove', touch, { passive:true });
  function build() {
    body.replaceChildren();
    words = [];
    let last = 0;
    for (const m of text.matchAll(/\S+/gu)) {
      if (m.index > last) body.append(text.slice(last, m.index));
      const span = body.ownerDocument.createElement('span');
      span.className = 'kw';
      span.textContent = m[0];
      body.append(span);
      words.push({ span, a: m.index, b: m.index + m[0].length });
      last = m.index + m[0].length;
    }
    if (last < text.length) body.append(text.slice(last));
  }
  function paint() {
    const now = words.findIndex(w => frame.pos < w.b);
    const cur = now < 0 ? words.length - 1 : now;
    words.forEach((w, i) => {
      w.span.classList.toggle('k-done', i < cur);
      w.span.classList.toggle('k-now', i === cur);
      w.span.classList.toggle('k-phrase', i > cur && w.b > frame.from && w.a < frame.to);
    });
    const target = words[cur]?.span;
    if (target && followed && scroller?.getBoundingClientRect) {
      const box = target.getBoundingClientRect(), view = scroller.getBoundingClientRect();
      if (box.bottom > view.bottom - 28 || box.top < view.top + 28) scroller.scrollBy?.({ top: box.top - view.top - view.height * .4, behavior: 'smooth' });
    }
  }
  return {
    get active() { return frame !== null; },
    set(value) { text = value; if (frame) { build(); paint(); } else body.textContent = value; },
    get text() { return text; },
    karaoke(next) {
      if (!next) { frame = null; body.textContent = text; return; }
      if (!frame) { followed = true; frame = next; build(); } else frame = next;
      paint();
    },
  };
}
const endpoint = '/api/orchestra';
const normalize = text => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

export function validTargets(targets, names) {
  return targets.length >= 1 && targets.length <= 4 && new Set(targets).size === targets.length
    && targets.every(id => id && names.has(id));
}

// The first snapshot is a watermark, not a backlog to read aloud.
export function eventReader(skip = () => {}) {
  let cursor;
  return (events, targets) => {
    const fresh = [];
    const initial = cursor === undefined;
    cursor ??= -Infinity;
    for (const event of [...events].sort((a, b) => a.seq - b.seq)) {
      if (event.seq <= cursor) continue;
      cursor = event.seq;
      if (!initial && (targets.includes(event.target) || (targets.length > 1 && event.target === moderator))) fresh.push(event);
      else skip(event);
    }
    return fresh;
  };
}

// Parts of one utterance cut by the recorder's length limit are sent as a single
// message. Only a part flagged `more` is held; anything else goes out at once.
export function utteranceJoiner(send, holdMs = 30000, incomplete = () => {}) {
  let parts = [], timer, gap = false;
  const finish = timedOut => {
    clearTimeout(timer);
    const text = parts.join(' '), bad = gap || (timedOut && text);
    parts = [];
    gap = false;
    // A lost middle part or a vanished continuation: never send the rest as a whole request.
    if (bad) incomplete();
    else if (text) send(text);
  };
  return {
    push(text, more, lost = false, cont = false) {
      // The tail of an utterance whose head is gone (timeout, reset, hang-up) is never a request alone.
      if (cont && !parts.length && !gap) return;
      if (text) parts.push(text);
      if (lost) gap = true;
      if (more && (parts.length || gap)) { clearTimeout(timer); timer = setTimeout(() => finish(true), holdMs); }
      else finish(false);
    },
    reset() { clearTimeout(timer); parts = []; gap = false; },
  };
}

export async function readStream(api, signal, receive) {
  const stream = await api(`${endpoint}/stream`, undefined, { stream:true, signal });
  const reader = stream.getReader(), decoder = new TextDecoder();
  let buffer = '';
  try {
    while (!signal.aborted) {
      const { value, done } = await reader.read();
      if (done || signal.aborted) break;
      const frames = (buffer + decoder.decode(value, { stream:true })).split(/\r?\n\r?\n/);
      buffer = frames.pop();
      for (const frame of frames) {
        const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5)).join('\n');
        if (!data) continue;
        let event;
        try { event = JSON.parse(data); } catch { continue; }
        if (typeof event?.target === 'string' && typeof event.turn === 'string' && event.turn &&
            typeof event.text === 'string' && typeof event.done === 'boolean') receive(event);
      }
    }
  } finally { reader.releaseLock(); }
}

// A polled final and the live stream share one transcript row and speech cursor.
export function turnReader(append, say, announce = () => true, webRtc = () => false, wait = () => {}) {
  const turns = new Map();
  let latest;
  function update({ target, turn, seq, text, done, requestId, silentVoice, waiting }, name, slot) {
    if (requestId && requestId !== latest) return;
    // A queue hint is a status line only: no transcript row, no speech.
    if (waiting === true) { if (name) wait(true); return; }
    if (text && name) wait(false);
    const key = JSON.stringify([target, String(turn ?? seq)]);
    let state = turns.get(key);
    if (state?.done) return;
    if (!state) {
      if (turns.size >= 256) turns.delete(turns.keys().next().value);
      state = { text:'', offset:0, requestId };
      turns.set(key, state);
    }
    if (!name) { turns.set(key, { done:true }); return; }
    if (silentVoice === true && webRtc()) state.muted = true;
    text = speechText(text, {partial:!done});
    // Some providers replay the complete first sentence before continuing
    // a cumulative update. Only collapse a previously observed, complete
    // prefix within this turn, never identical answers from different turns.
    const prefix = state.text.length >= 12 && /[.!?…][»”"]*$/u.test(state.text) &&
      text.startsWith(state.text) && text.slice(state.text.length).trimStart().startsWith(state.text)
      ? state.text : state.prefix;
    if (prefix && text.startsWith(prefix)) {
      const tail = text.slice(prefix.length).trimStart();
      if (tail.startsWith(prefix)) text = tail;
    }
    if (!done && text.length <= state.text.length) return;
    // A silent final (e.g. [QUIET]) must not flush an earlier unfinished draft.
    // Never replay a spoken prefix when the final answer has been rewritten.
    if (!text.startsWith(state.text.slice(0, state.offset))) state.muted = true;
    state.text = text;
    if (done) turns.set(key, { done:true });
    if (!text) return;
    state.render ??= append(name);
    state.render(text);
    if (state.muted) return;
    while (state.offset < text.length) {
      const rest = text.slice(state.offset);
      let end = sentenceEnd(rest, done) || (done ? rest.length : 0);
      if ((!end || end > 160) && rest.length > 160) {
        end = rest.lastIndexOf(' ', 160) + 1 || 160;
        if (/[\uD800-\uDBFF]/.test(rest[end - 1])) end--;
      }
      if (!end) break;
      const phrase = rest.slice(0, end).trim();
      const from = state.offset + (rest.length - rest.trimStart().length);
      state.offset += end;
      if (!phrase || /^[.!?…»”"]+$/u.test(phrase)) continue;
      if (!state.started && phrase.length >= 12 && /[.!?…][»”"]*$/u.test(phrase)) state.prefix = phrase;
      const lead = state.started || !announce() ? '' : `${name.split(' · ')[0]}. `;
      // The row and the span of the text being spoken let the view follow the voice (karaoke).
      say(lead + phrase, slot, { row: state.render, from, to: from + phrase.length, lead: lead.length });
      state.started = true;
    }
  }
  // The text of an interrupted reply always stays in the history, marked as such.
  // `provisional`: a voice-activity hit without a committed utterance (no mark).
  function interrupt(provisional = false) {
    for (const state of turns.values()) {
      state.muted = true;
      if (!provisional && !state.done && state.requestId && state.requestId === latest) state.render?.interrupted?.();
    }
  }
  function reset() {
    for (const key of turns.keys()) turns.set(key, { done:true });
  }
  return { update, interrupt, reset, select(id) { latest = id; } };
}

const speechLang = () => i18nData('voice.speechLang', 'en-US');
const localVoices = synth => synth?.getVoices().filter(v => v.lang.toLowerCase().split(/[-_]/)[0] === speechLang().split('-')[0].toLowerCase()) || [];
const voiceId = v => v.voiceURI || v.name;

// The live draft row: a short clamp (tap expands), a close button, and a dismissal that holds until new speech.
export function liveDraft(row, textEl, closeBtn) {
  let dismissed = false;
  const hide = () => { textEl.textContent = ''; row.hidden = true; row.classList?.remove('open'); };
  const box = {
    set(text) {
      if (!text) { dismissed = false; return hide(); }
      if (dismissed) return;
      textEl.textContent = text;
      row.hidden = false;
    },
    clear() { dismissed = false; hide(); },
  };
  if (closeBtn) closeBtn.onclick = e => { e?.stopPropagation?.(); dismissed = true; hide(); };
  textEl.onclick = () => row.classList?.toggle('open');
  return box;
}

export function speech(browser, send, status, api, onInterrupt, hidden = () => false, live = () => {}, karaoke = null, hooks = {}) {
  const Recognition = browser.SpeechRecognition || browser.webkitSpeechRecognition;
  const synth = browser.speechSynthesis;
  const canSpeak = !!(synth && browser.SpeechSynthesisUtterance);
  let boostedOutput, boostedSource, renderAbort, volumeTimer, resumePart;
  let active = false, listener, timer, current, echo = '', echoUntil = 0;
  // While the user is talking no reply is started: phrases wait in the queue
  // and are discarded if the utterance turns into a new request.
  // Hybrid live text: a browser recognizer only paints a draft while the user talks;
  // the final text always comes from Whisper and replaces it.
  // On by default when the browser can recognize speech; dropped for the session on any conflict.
  let draftOn = !!Recognition, drafter, draftAt = 0;
  function dropDraft() {
    if (!drafter && !draftOn) return;
    draftOn = false;
    stopDraft();
  }
  // A failure right after the second capture started points at a microphone conflict.
  const conflict = () => { if (drafter && Date.now() - draftAt < 5000) dropDraft(); };
  function stopDraft(again = false) {
    const old = drafter;
    drafter = null;
    live('');
    try { old?.abort(); } catch { /* Already ended. */ }
    if (again && old) setTimeout(startDraft, 300);
  }
  function startDraft() {
    if (!draftOn || !Recognition || drafter || !active || paused || muted || hidden()) return;
    try {
      const rec = drafter = new Recognition();
      draftAt = Date.now();
      rec.draft = true; // display-only; never produces requests
      rec.lang = 'ru-RU';
      rec.continuous = true;
      rec.interimResults = true;
      rec.onresult = e => {
        if (rec !== drafter || muted) return; // a result that arrives after "microphone off" is never painted
        let text = '';
        for (let i = 0; i < e.results.length; i++) text += ' ' + e.results[i][0].transcript;
        const words = normalize(text);
        live(words && !playback().includes(` ${words} `) ? text.trim() : '');
      };
      rec.onerror = e => {
        if (rec !== drafter) return;
        drafter = null;
        if (!['no-speech', 'aborted'].includes(e?.error)) { draftOn = false; live(''); }
      };
      rec.onend = () => { if (rec === drafter) { drafter = null; setTimeout(startDraft, 300); } };
      rec.start();
    } catch { drafter = null; }
  }
  let userVoice = false, holdTimer;
  function hold(ms) { userVoice = true; clearTimeout(holdTimer); holdTimer = setTimeout(release, ms); }
  function release() {
    clearTimeout(holdTimer);
    if (!userVoice) return;
    userVoice = false;
    next();
  }
  const queue = [];
  const supportsRtc = !!api && rtcSupported(browser);
  let useRtc = false, fellBack = false, rtc, neuralVoice, radio, bargeEnabled = true, silenceMs = 1500;
  // GPT-Live: OpenAI's full-duplex voice model. It speaks and hears by itself; the standard queue, TTS and VAD stay idle.
  const supportsLive = !!api && liveSupported(browser);
  let useLive = false, liveSession, liveOptions = { voice: '', video: false };
  let sayId = 0, rtcPhase = 'listening', awaitingReply = false, capturing = false, issue = '';
  const phases = {
    recognizing:t('Recognizing…'), thinking:t('Thinking…'), synthesizing:t('Synthesizing…'),
    speaking:t('Speaking…'), paused:t('Paused…'),
  };
  function showPhase(phase) {
    // The interrupt sent with a new request can acknowledge with listening
    // before the first reply audio job. A manual interrupt has no pending reply.
    if (phase === 'listening' && awaitingReply) phase = 'thinking';
    if (phase === 'synthesizing' || phase === 'speaking') awaitingReply = false;
    karaoke?.phase(phase);
    if (issue) status(issue);
    else if (phase === 'listening') status(idle());
    else if (typeof phase === 'string' && Object.hasOwn(phases, phase)) status(phases[phase], phase);
    else return;
    rtcPhase = phase;
  }
  let server = false, muted = false, paused = false, preferred = '', rate = 1;
  const idle = () => muted ? t('Microphone is off') : capturing ? t('Listening…') : t('Turning on the microphone…');
  const failure = message => { conflict(); return hidden() ? pause() : stop(message); };
  const playback = () => current || Date.now() < echoUntil ? echo : '';
  const joiner = utteranceJoiner(text => send(text), 30000, () => {
    // One short request, spoken only while the call is live; nothing from the fragments is sent.
    if (!active || paused) return;
    status(t('Did not catch the whole phrase · please repeat'));
    if (canSpeak || rtc) { queue.push({ text:t('I did not catch the whole phrase. Please repeat.') }); next(); }
  });
  const capture = () => microphone(browser, api, (text, recordedEcho, more, lost, cont) => {
    if (!more) stopDraft(true);
    const words = normalize(text);
    joiner.push(words && !isSpeechNoise(text) && !recordedEcho.includes(` ${words} `) ? text : '', more, lost, cont);
  }, () => { hold(30000); interrupt(false, false, true); }, status, failure, playback, pause, () => { capturing = true; release(); }, () => silenceMs,
    () => status(t('Nothing recognized · repeat')));
  function interrupt(forReply = false, audioOnly = false, provisional = false) {
    awaitingReply = !!rtc && forReply === true;
    if (!audioOnly) onInterrupt?.(provisional);
    queue.length = 0;
    karaoke?.stop(); // speech is cut: stop following it
    rtc?.interrupt();
    if (rtc?.open) showPhase('listening');
    if (!current) return;
    current = null;
    echoUntil = Date.now() + 900;
    synth.cancel();
    status(idle());
  }
  function detach() {
    clearTimeout(recoverTimer);
    clearTimeout(volumeTimer);
    volumeTimer = null;
    boostedOutput?.close();
    boostedOutput = null;
    capturing = false;
    issue = '';
    userVoice = false;
    clearTimeout(holdTimer);
    clearTimeout(timer);
    rtc?.close();
    rtc = null;
    liveSession?.close();
    liveSession = null;
    const old = listener;
    listener = null;
    joiner.reset();
    stopDraft();
    try { old?.abort(); } catch { /* Already ended or failed to start. */ }
  }
  function pause(message) {
    if (!active || paused) return;
    conflict();
    paused = true;
    detach();
    interrupt();
    status(t('{message} · tap “Resume”', { message: typeof message === 'string' ? message : t('Pause') }));
  }
  function stop(message = t('Microphone is off')) {
    active = paused = muted = false;
    detach();
    interrupt();
    status(Recognition || server || useRtc || useLive ? message : t('Recognition is unavailable. Use text.'));
  }
  function syncRadio() {
    if (radio !== undefined) rtc?.radio(radio.enabled, radio.targets, rate, neuralVoice);
  }
  // The call is never paused by the app itself (minimising, visibility, silence). When the platform takes the
  // microphone or the transport away, reconnect on our own; give up (a manual Resume) only after repeated failures.
  let recoveries = 0, recoverTimer;
  function recover(reason) {
    if (!active || paused) return;
    if (recoveries >= 5) return pause(reason);
    const delay = 1000 * 2 ** recoveries++;
    status(t('{message} · reconnecting…', { message: reason }));
    clearTimeout(recoverTimer);
    recoverTimer = setTimeout(function retry() {
      if (!active || paused || rtc) return;
      if (browser.document?.hidden) { recoverTimer = setTimeout(retry, 1000); return; } // wait for the screen, do not burn attempts
      startRtc();
    }, delay);
  }
  function startLive() {
    capturing = false;
    issue = t('Connecting GPT-Live…');
    status(issue);
    liveSession = liveClient(browser, api, {
      ...liveOptions, fileTurn:hooks.fileTurn,
      ready() {
        capturing = true;
        issue = '';
        showPhase('listening');
        hooks.liveReady?.(liveSession);
      },
      row: role => hooks.row ? hooks.row(role) : () => {},
      phase: showPhase,
      usage: info => hooks.usage?.(info),
      failed(error) {
        liveSession = null;
        capturing = false;
        issue = '';
        if (error?.name === 'NotAllowedError' || error?.name === 'SecurityError') return stop(t('No microphone permission. You can type instead.'));
        if (error?.name === 'LimitReached') return stop(error.message || t('GPT-Live limit reached'));
        if (error?.name === 'PlaybackBlocked') return stop(t('The browser blocked audio playback. Tap Start call again.'));
        if (error?.name === 'TrackEnded') return stop(t('Microphone unavailable'));
        if (error?.name === 'ConnectionLost') return stop(t('Connection lost'));
        stop(typeof error?.message === 'string' && error.status ? error.message : t('Could not connect GPT-Live.'));
      },
    });
    liveSession.mute(muted);
    liveSession.start();
  }
  function startRtc() {
    rtcPhase = 'listening';
    issue = t('Connecting WebRTC…');
    status(issue);
    rtc = rtcClient(browser, api, {
      voice:neuralVoice,
      bargeEnabled,
      ready(problem) {
        if (silenceMs !== 1500 && !rtc.vad(silenceMs)) return;
        recoveries = 0;
        capturing = true;
        issue = problem;
        showPhase('listening'); next(); syncRadio(); startDraft();
      },
      availability(problem) {
        issue = problem;
        showPhase(rtcPhase);
      },
      transcript(text) { stopDraft(true); if (!isSpeechNoise(text)) send(text); },
      phase:showPhase,
      chunk(event) { karaoke?.chunk(event.index, event); },
      failed(error) {
        stopDraft();
        rtc = null;
        awaitingReply = false;
        capturing = false;
        issue = '';
        if (error?.name === 'PermissionTimeout') return pause(t('Microphone unavailable'));
        if (error?.name === 'TrackEnded') return recover(t('Microphone unavailable'));
        if (error?.name === 'ConnectionLost') return recover(t('Connection lost'));
        if (error?.name === 'NotAllowedError') return stop(t('No microphone permission. You can type instead.'));
        if (!server && !Recognition) return pause(t('Could not connect'));
        useRtc = false;
        fellBack = true;
        if (volume() > 100) boostedOutput ||= voiceOutput(browser);
        status(t('Simplified mode · {state}', { state: idle() }));
        listen();
        next(); // Only phrases not yet handed to the channel remain queued.
      },
    });
    rtc.mute(muted);
    rtc.start();
  }
  function listen() {
    if (!active || muted || paused) return;
    if (hidden()) return pause(); // Only when the host says so; the Mini App never does.
    if (server) {
      listener = capture();
      listener.start();
      startDraft();
      return;
    }
    try {
      const rec = listener = new Recognition();
      rec.onstart = () => {
        if (listener !== rec) return;
        capturing = true;
        if (!current) status(idle());
      };
      rec.lang = speechLang();
      rec.continuous = true;
      rec.interimResults = true;
      rec.onresult = e => {
        if (rec !== listener) return;
        const finals = [];
        let interim = '';
        for (let i = e.resultIndex; i < e.results.length; i++) {
          const result = e.results[i];
          const text = result[0].transcript.trim();
          if (!result.isFinal && text) interim += (interim ? ' ' : '') + text;
          const words = normalize(text);
          if (!words || isSpeechNoise(text) || playback().includes(` ${words} `)) continue;
          interrupt(false, false, !result.isFinal);
          if (!result.isFinal) hold(2500);
          if (result.isFinal) finals.push(text);
        }
        live(finals.length ? '' : interim);
        if (finals.length) { send(finals.join(' ')); release(); }
      };
      rec.onerror = e => {
        // 'aborted' is raised when playback takes audio focus; onend restarts listening.
        if (listener !== rec || e.error === 'no-speech' || e.error === 'aborted') return;
        failure(['not-allowed', 'service-not-allowed'].includes(e.error)
          ? t('No microphone permission. You can type instead.') : t('Recognition is unavailable. You can type instead.'));
      };
      rec.onend = () => {
        if (listener !== rec) return;
        listener = null;
        capturing = false;
        if (!current) status(idle());
        if (hidden()) return pause();
        timer = setTimeout(listen, 200);
      };
      rec.start();
    } catch { stop(t('Could not turn on the microphone. You can type instead.')); }
  }
  // SpeechSynthesis has no PCM output and caps volume at 1. For a boost use
  // the existing authenticated local Piper endpoint, never an external voice.
  async function boosted(line, text) {
    const output = boostedOutput;
    renderAbort = new AbortController();
    try {
      const bytes = await api('/api/orchestra/replay', { voice:rtcVoice(neuralVoice, false), text },
        { audio:true, signal:renderAbort.signal });
      if (current !== line) return;
      const buffer = await output.context.decodeAudioData(bytes);
      if (current !== line) return;
      const source = boostedSource = output.context.createBufferSource();
      source.buffer = buffer;
      source.playbackRate.value = rate;
      source.connect(output.input);
      source.onended = () => {
        if (current !== line) return;
        boostedSource = renderAbort = null;
        line.onend();
      };
      source.start();
      line.onstart();
    } catch {
      if (current !== line) return;
      boostedSource = renderAbort = null;
      line.volume = Math.min(1, volume() / 100);
      synth.speak(line);
    }
  }
  function next() {
    clearTimeout(volumeTimer);
    volumeTimer = null;
    if (current || !queue.length || !active || paused || userVoice) return;
    if (rtc) {
      while (rtc?.open && queue.length && rtc.say(queue[0].text, rate, neuralVoice, sayId + 1)) {
        const sent = queue.shift(); // never inside an optional call: it would be skipped without karaoke
        karaoke?.sent(sent.seg, rate, ++sayId);
      }
      return;
    }
    if (!canSpeak) { queue.length = 0; karaoke?.stop(); return; }
    const { text, slot, seg, offset = 0 } = queue.shift();
    const line = new browser.SpeechSynthesisUtterance(text);
    const voices = localVoices(synth);
    line.lang = speechLang();
    if (voices.length) line.voice = voices.find(v => voiceId(v) === preferred) || voices[slot % voices.length];
    line.rate = rate;
    line.volume = Math.min(1, volume() / 100);
    line.pitch = [1, .85, 1.15, .95, 1.25][slot];
    echo = `${playback().trimEnd()} ${normalize(text)} `.slice(-600);
    current = line;
    line.onstart = () => { if (current === line) karaoke?.start(seg, rate); };
    resumePart = { text, slot, seg, offset };
    line.onboundary = e => {
      if (line !== current || e?.name === 'sentence' || !Number.isInteger(e.charIndex)) return;
      resumePart = { text:text.slice(e.charIndex), slot, seg, offset:offset + e.charIndex };
      karaoke?.boundary(seg, offset + e.charIndex);
    };
    line.onend = () => {
      if (line !== current) return;
      karaoke?.end(seg);
      current = null;
      echoUntil = Date.now() + 900;
      status(idle());
      next();
    };
    // A failed utterance (or one cancelled by the engine) skips that phrase only:
    // the microphone keeps listening and the rest of the queue continues.
    line.onerror = () => {
      if (line !== current) return;
      karaoke?.end(seg, false);
      current = null;
      echoUntil = Date.now() + 900;
      status(idle());
      next();
    };
    status(muted ? t('Speaking · microphone is off') : t('Speaking · you can interrupt'));
    if (volume() > 100 && boostedOutput) boosted(line, text);
    else synth.speak(line);
  }
  return {
    adjustSpeech() {
      if (!active || paused || useLive || rtc || !canSpeak) return;
      if (api && volume() > 100) boostedOutput ||= voiceOutput(browser);
      if (renderAbort || (!current && !volumeTimer)) return;
      // Native engines snapshot volume at speak(). Resume at the last known
      // word after dragging instead of replaying the entire answer on each tick.
      if (current) {
        current = null;
        synth.cancel();
        queue.unshift(resumePart);
      }
      clearTimeout(volumeTimer);
      volumeTimer = setTimeout(next, 80);
    },
    filePicker(open) { listener?.filePicker?.(open); },
    silence() { interrupt(false, true); },
    get supported() { return !!Recognition || server || useRtc || useLive; },
    get canSpeak() { return canSpeak || useRtc || useLive; },
    supportsRtc, supportsLive,
    get liveEnabled() { return useLive; },
    get live() { return liveSession; },
    useLive(enabled, options) {
      if (active) return;
      useLive = supportsLive && enabled === true;
      if (options) liveOptions = { voice: String(options.voice || ''), video: options.video === true };
      if (useLive) { useRtc = false; fellBack = false; }
    },
    get rtcEnabled() { return useRtc; },
    get fallback() { return fellBack && !useRtc; },
    get drafting() { return draftOn; },
    setSilence(ms) { silenceMs = ms; rtc?.vad(ms); },
    // Full duplex: the microphone is never deaf while a reply is generated or spoken, so this is always on.
    barge() { bargeEnabled = true; rtc?.barge(true); },
    useRtc(enabled) {
      if (!active) { useRtc = supportsRtc && enabled === true && !useLive; if (useRtc) fellBack = false; }
    },
    useServer(enabled) {
      if (!active) server = Boolean(enabled && api && capture().supported);
      return server;
    },
    get active() { return active; },
    get muted() { return muted; },
    get listening() { return active && capturing && !issue && !paused && !muted; },
    get paused() { return paused; },
    configure(id, speed, neural) { preferred = id; rate = speed; neuralVoice = neural; syncRadio(); },
    radio(enabled, targets) {
      radio = { enabled:enabled === true && targets.length === 1 && targets[0] === moderator, targets };
      syncRadio();
    },
    start() {
      if ((active && !paused) || hidden() || (!Recognition && !server && !useRtc && !useLive)) return;
      active = true;
      paused = false;
      if (useLive) return startLive();
      if (useRtc) return startRtc();
      if (api && volume() > 100) boostedOutput ||= voiceOutput(browser);
      status(idle());
      listen();
    },
    toggleMute() {
      if (!active || paused || hidden()) return;
      muted = !muted;
      if (liveSession) {
        liveSession.mute(muted);
        status(muted ? t('Microphone is off') : idle());
        return;
      }
      if (rtc) {
        rtc.mute(muted);
        // The live draft listens to the microphone on its own, apart from the call: it must stop with the mute
        // (otherwise it keeps painting what it hears, the bot's own voice included) and resume with the unmute.
        if (muted) stopDraft(); else if (rtc.open) startDraft();
        if (rtc && !rtc.open) showPhase(rtcPhase);
        return;
      }
      if (muted) {
        // Turning the microphone off is not a hang-up: the phrase just spoken must still be recognised and sent.
        const old = listener;
        if (!rtc && old?.finish) { listener = null; capturing = false; stopDraft(); old.finish().catch(() => {}); }
        else if (!rtc && !server && typeof old?.stop === 'function') { try { old.stop(); } catch { detach(); } } // final result still arrives via onresult
        else detach();
      }
      status(current ? (muted ? t('Speaking · microphone is off') : t('Speaking · you can interrupt')) : idle());
      if (!muted) listen();
    },
    stop, interrupt, pause,
    say(text, slot, range) {
      if (!active || paused || useLive || (!canSpeak && !rtc)) return;
      // Keep utterances short for mobile synthesis engines.
      const parts = speechText(text).match(/[\s\S]{1,180}(?:\s|$)|[\s\S]{1,180}/gu) || [];
      const total = Math.max(1, parts.reduce((sum, part) => sum + part.length, 0) - (range?.lead || 0));
      let used = 0;
      parts.forEach((part, i) => {
        let seg;
        if (karaoke && range?.row) {
          // Spread the phrase's span of the row text over its parts in proportion to what is spoken.
          const lead = i === 0 ? Math.min(range.lead || 0, part.length - 1) : 0;
          const at = n => range.from + Math.round(Math.max(0, n) / total * (range.to - range.from));
          const from = at(used), to = i === parts.length - 1 ? range.to : at(used + part.length - lead);
          seg = karaoke.plan(range.row, from, Math.max(to, from), { len: part.length, lead, rate });
          used += part.length - lead;
        }
        queue.push({ text: part, slot, seg });
      });
      next();
    },
  };
}

function setupPlayback(panel, voice, controls) {
  const synth = window.speechSynthesis;
  const picker = panel.querySelector('.speaker'), speed = panel.querySelector('.speed');
  const key = 'voice.playback';
  let saved;
  try { saved = JSON.parse(window.localStorage.getItem(key)); } catch { /* Private WebView */ }
  let id = saved?.id || '';
  const neural = panel.querySelector('.neural');
  let choice = saved?.neural, fishAvailable = false;
  neural.value = rtcVoice(choice, fishAvailable);
  for (const rate of [.75, 1, 1.15, 1.25, 1.5, 1.75, 2]) speed.add(new Option(`${rate}×`, String(rate)));
  speed.value = String(saved?.rate || 1);
  if (!speed.value) speed.value = '1';
  function refresh() {
    picker.replaceChildren(new Option(t('Auto · by participants'), ''));
    for (const v of localVoices(synth)) picker.add(new Option(v.name, voiceId(v)));
    picker.value = id;
    if (!picker.value) picker.value = '';
    voice.configure(id, Number(speed.value), neural.value);
  }
  picker.onchange = neural.onchange = speed.onchange = event => {
    if (event.target === neural) choice = neural.value;
    id = picker.value;
    const rate = Number(speed.value);
    voice.configure(id, rate, neural.value);
    try { window.localStorage.setItem(key, JSON.stringify({ id, rate, neural:choice })); } catch { /* Session only */ }
    controls();
  };
  refresh();
  synth?.addEventListener?.('voiceschanged', refresh);
  return {
    setFish(available, street) {
      if (available === fishAvailable) return;
      fishAvailable = available;
      if (available) {
        neural.add(new Option('Orbit Custom · Fish', 'fish'), 0);
        if (street) neural.add(new Option('English Street · Fish', 'fish-street'), 1);
      } else {
        for (const option of [...neural.options]) if (isFishVoice(option.value)) option.remove();
      }
      neural.value = rtcVoice(!street && choice === 'fish-street' ? null : choice, available);
      voice.configure(id, Number(speed.value), neural.value);
    },
    dispose() { synth?.removeEventListener?.('voiceschanged', refresh); },
  };
}

export function mountVoice(body, api, initial, tg, reopen) {
  const panel = document.createElement('div');
  panel.className = 'voice';
  panel.dataset.background = t('background');
  panel.innerHTML = `
    <header class="call-bar">
      <button class="collapse" aria-label="${t('Minimize call')}">${icon('collapse')}</button>
      <button class="home" title="${t('To the Orchestrator')}" aria-label="${t('To the Orchestrator')}">${icon('orbit')}</button>
      <div class="call-title"><small></small><strong>${t('Orchestrator')}</strong></div>
      <button class="external" hidden title="${t('Open in browser')}" aria-label="${t('Open in browser')}">${icon('external')}</button>
      <button class="add" title="${t('Add participant')}" aria-label="${t('Add participant')}">${icon('add')}</button>
      <button class="settings-toggle" aria-expanded="false" aria-label="${t('Settings')}" title="${t('Settings')}">${icon('settings')}</button>
    </header>
    <div class="connection" role="status">${t('Connecting…')}</div>
    <div class="play-error" role="alert" hidden></div>
    <section class="voice-settings" hidden>
    <b>${t('Settings')}</b>
    <div class="participants"></div>
    <small class="meeting"></small>
    <div class="playback live-setting" hidden>
      <label>${t('Voice engine')}<select class="engine" autocomplete="off">
        <option value="std">${t('Standard · browser, Piper or Fish')}</option><option value="live">${t('GPT-Live · full-duplex')}</option>
      </select></label>
      <label class="live-only" hidden>${t('GPT-Live voice')}<select class="live-voice" autocomplete="off"></select></label>
      <label class="background live-only" hidden><input type="checkbox" class="live-video" autocomplete="off"><span>${t('Allow screen and camera')}<small>${t('Video is billed at a higher rate and goes to OpenAI. Applies from the next call.')}</small></span></label>
      <small class="live-note" role="status"></small>
    </div>
    <small class="provider"></small>
    <div class="playback soul-setting" hidden>
      <label>${t('Orchestrator style · Telegram, calls and Siri')}<select class="soul-mode">
        <option value="work">${t('Cofounder')}</option><option value="chill">${t('Chill')}</option>
      </select></label>
      <small role="status"></small>
    </div>
    <div class="playback std-voice">
      <div><label>${t('Voice')}<select class="speaker"></select></label><label hidden>${t('Voice for calls and replay')}<select class="neural"><option value="dmitri">${t('Dmitri · Piper')}</option><option value="irina">${t('Irina · Piper')}</option></select></label><label>${t('Speed')}<select class="speed"></select></label></div>
      <label class="pause-setting">${t('Pause at the end of a phrase')}
        <select class="silence-ms" autocomplete="off">
          <option value="900">${t('Fast · 0.9 s')}</option>
          <option value="1500" selected>${t('Comfortable · 1.5 s')}</option>
          <option value="2200">${t('Long thoughts · 2.2 s')}</option>
          <option value="3500">${t('Very long · 3.5 s')}</option>
          <option value="5000">${t('Do not interrupt · 5 s')}</option>
        </select>
      </label>
    </div>
    <label class="background radio" hidden><input type="checkbox" autocomplete="off"><span>${t('Walkie-talkie')}<small>${t('Speak important orchestrator messages during the call.')}</small></span></label>
    <small>${t('After you start, speech is sent for recognition automatically. Use headphones to avoid echo.')}</small>
    <button class="settings-done">${t('Done')}</button>
    </section>
    <div class="transcript" role="log" aria-label="${t('Conversation')}">
      <figure class="visual"><div class="halo">${orb()}<span class="mute-badge">${icon('muted')}</span></div><figcaption><span class="state" role="status"></span><span class="repeat-status" role="status">${t('Replaying · microphone is off')}</span></figcaption></figure>
    </div>
    <div class="voice-dock">
      <div class="call-files" aria-live="polite" hidden></div>
      <div class="modes">
        <input type="file" multiple hidden>
        <button class="call-attach" title="${t('Attach a photo or file')}">${icon('attach')}${t('Send a file')}</button>
        <button class="voice-choice" aria-expanded="false" aria-label="${t('Volume and speed')}"><span class="volume-icon"></span><span class="voice-name"></span></button>
      </div>
      <div class="sound-panel" hidden>
        <label class="sound-level"><span>${t('Voice volume')}</span><output></output>
          <input type="range" min="0" max="150" step="1" aria-label="${t('Voice volume')}">
        </label>
        <div class="sound-options">
          <button class="silence-output"></button>
          <label>${t('Speed')} <select class="quick-speed"></select></label>
        </div>
      </div>
      <div class="controls"><button class="toggle"></button><button class="mute"></button><button class="interrupt">${icon('interrupt')}${t('Interrupt')}</button><button class="share-screen" hidden aria-pressed="false" aria-label="${t('Share screen')}" title="${t('Share screen')}">${icon('screen')}</button><button class="share-camera" hidden aria-pressed="false" aria-label="${t('Camera')}" title="${t('Camera')}">${icon('camera')}</button><button class="stop">${icon('stop')}${t('Stop')}</button></div>
      <div class="live" role="status" aria-live="polite" hidden><span class="live-text"></span><button type="button" class="live-x" aria-label="${t('Hide')}">✕</button></div>
      <form autocomplete="off"><input aria-label="${t('Your message')}" placeholder="${t('Type a message')}" required><button aria-label="${t('Send')}">${icon('send')}</button></form>
      <small class="fish-notice" hidden>${t('Text to speak is sent to Fish Audio')}</small>
    </div>`;
  body.append(panel);
  const find = selector => panel.querySelector(selector);
  const participants = find('.participants'), log = find('.transcript'), input = find('form input');
  const toggle = find('.toggle'), add = find('.add'), interrupt = find('.interrupt');
  const connection = find('.connection'), visual = find('.visual');
  const choice = find('.voice-choice');
  let replaying = false, errorTimer;
  function holdPlayback() {
    if (!voice.active || voice.paused) return;
    replaying = true;
    const restore = !voice.muted;
    panel.classList.add('replaying');
    if (restore) voice.toggleMute();
    voice.silence();
    voice.radio(false, targets);
    controls();
    return () => {
      replaying = false;
      panel.classList.remove('replaying');
      if (!voice.active || disposed) return;
      voice.radio(radioChoice.checked, targets);
      if (restore && voice.muted) voice.toggleMute();
      controls();
    };
  }
  function playbackOptions() {
    return { voice:find('.neural').value, rate:Number(find('.speed').value), hold:holdPlayback,
      error(message) {
        const alert = find('.play-error');
        alert.hidden = false;
        alert.textContent = message;
        clearTimeout(errorTimer);
        errorTimer = setTimeout(() => { alert.hidden = true; }, 3500);
      } };
  }
  let targets = [initial || ''], names = new Map(), ready = false, disposed = false, timer, generation = 0;
  let controller, retry, callId, requestId, seq = 0;
  const picker = find('input[type=file]'), attach = find('.call-attach'), files = find('.call-files');
  let waiting = '';
  const tray = composerTray(api, t, {
    error: message => playbackOptions().error(message),
    change() {
      renderTray(files, tray, { t });
      if (!waiting || tray.busy) return;
      const text = waiting;
      waiting = '';
      if (tray.failed || !tray.items.length) input.value = [text, input.value].filter(Boolean).join(' ');
      else send(text);
    },
  });
  attach.onclick = () => { voice.filePicker(true); picker.click(); };
  picker.oncancel = () => voice.filePicker(false);
  picker.onchange = () => {
    voice.filePicker(false);
    if (!disposed && leaderOnly()) tray.add(picker.files);
    picker.value = '';
  };
  function discardFiles() {
    waiting = '';
    for (const item of [...tray.items]) tray.remove(item.key);
  }
  function interruptTurn(provisional = false) {
    turns.interrupt(provisional);
    // Noise or an unfinished phrase must not supersede the reply on the server.
    if (provisional || !requestId) return;
    requestId = null;
    turns.select(null);
    api(`${endpoint}/interrupt`, {callId,target:targets[0],seq}).catch(()=>{});
  }
  function endCall() {
    if (!callId) return;
    if (waiting) { input.value = [waiting, input.value].filter(Boolean).join(' '); waiting = ''; }
    const id = callId;
    callId = null;
    api(`${endpoint}/end`, {callId:id}, {keepalive:true}).catch(()=>{});
  }
  const turns = turnReader(append, (text, slot) => !replaying && voice.say(text, slot), () => targets.length > 1, () => voice.rtcEnabled,
    busy => { connection.textContent = busy ? t('Session is busy, the reply will come shortly') : ''; });
  const watermark = () => eventReader(event => turns.update(event, null));
  let read = watermark();
  const mini = document.createElement('div');
  mini.className = 'voice voice-mini';
  mini.innerHTML = `<div class="state" role="status"></div><div class="controls">
    <button class="mute"></button><button class="stop">${t('Stop')}</button><button class="open">${t('Open')}</button></div>`;
  const radioChoice = find('.radio input');
  const liveBox = liveDraft(find('.live'), find('.live-text'), find('.live-x'));
  let serverSpeech = false;
  const settings = find('.voice-settings');
  const gear = find('.settings-toggle');
  function showSettings(open) {
    if (open) showSound(false);
    settings.hidden = !open;
    gear.setAttribute('aria-expanded', String(open));
    if (!open) log.scrollTop = log.scrollHeight;
  }
  const sounds = find('.sound-panel'), slider = find('.sound-level input');
  const silenceOutput = find('.silence-output'), speed = find('.speed'), quickSpeed = find('.quick-speed');
  let previousVolume = volume() || 100;
  function displayVolume() {
    const n = volume();
    if (n) previousVolume = n;
    slider.value = n;
    slider.setAttribute('aria-valuetext', `${n}%`);
    find('.sound-level output').textContent = `${n}%`;
    find('.volume-icon').innerHTML = icon(n ? 'speaker' : 'silent');
    silenceOutput.textContent = n ? t('Mute voice') : t('Unmute voice');
    choice.setAttribute('aria-label', `${t('Volume and speed')} · ${n}%`);
  }
  function adjust(n) {
    setVolume(n);
    displayVolume();
    voice.adjustSpeech();
  }
  slider.oninput = () => adjust(Number(slider.value));
  silenceOutput.onclick = () => adjust(volume() ? 0 : previousVolume);
  quickSpeed.onchange = () => { speed.value = quickSpeed.value; speed.dispatchEvent(new Event('change')); };
  function showSound(open) {
    sounds.hidden = !open;
    choice.setAttribute('aria-expanded', String(open));
    if (open) { showSettings(false); slider.focus({preventScroll:true}); }
  }
  choice.onclick = () => showSound(sounds.hidden);
  sounds.onkeydown = event => {
    if (event.key === 'Escape') { event.stopPropagation(); showSound(false); choice.focus(); }
  };
  displayVolume();
  gear.onclick = () => showSettings(settings.hidden);
  find('.settings-done').onclick = () => showSettings(false);
  find('.collapse').onclick = () => document.getElementById('sheet-close')?.click();
  function preference(key) {
    try { return localStorage.getItem('voice.' + key) !== 'false'; } catch { return true; }
  }
  function remember(key, value) {
    try { localStorage.setItem('voice.' + key, String(value)); } catch { /* private browsing */ }
  }
  radioChoice.checked = preference('radio');
  let minimized = false, deactivated = tg?.isActive === false;
  // Only for the indicator. The call is never paused, muted or refused because the app is minimised, hidden or inactive.
  const inBackground = () => document.hidden || deactivated;
  const hidden = () => false;
  let replyingNow = false;
  const voice = speech(window, text => {
    send(text);
  }, (message, phase = '') => {
    if (!voice.active || voice.paused) { endCall(); if (replaying) stopReplay(); }
    if (disposed) return;
    replyingNow = ['thinking', 'synthesizing', 'speaking'].includes(phase) || message.startsWith(t('Speaking'));
    // The phrase is sent and the reply began, or the microphone went off: the draft has nothing left to show.
    if (replyingNow || !voice.active || voice.muted) liveBox.clear();
    for (const root of [panel, mini]) {
      const state = root.querySelector('.state');
      state.dataset.phase = phase || (message.startsWith(t('Listening')) ? 'listening' : message.startsWith(t('Speaking')) ? 'speaking' : '');
      state.textContent = message;
    }
    if (!voice.active && minimized) dispose();
    else controls();
  }, api, interruptTurn, hidden, liveBox.set, createKaraoke(), {
    fileTurn(text) {
      if (!tray.items.length) return false;
      send(text);
      return true;
    },
    row: role => append(role === 'user' ? t('Me') : t('Orchestrator'), ''),
    usage: info => liveUsage(info),
  });
  const playback = setupPlayback(panel, voice, controls);
  quickSpeed.replaceChildren(...[...speed.options].map(option => option.cloneNode(true)));
  const silence = find('.silence-ms');
  try { silence.value = localStorage.getItem('voice.silenceMs') || '1500'; } catch { /* Session only */ }
  if (!silence.value) silence.value = '1500';
  voice.setSilence(Number(silence.value));
  silence.onchange = () => {
    remember('silenceMs', silence.value);
    voice.setSilence(Number(silence.value));
  };
  voice.barge();
  radioChoice.onchange = () => {
    remember('radio', radioChoice.checked);
    if (!replaying) voice.radio(radioChoice.checked, targets);
  };
  // GPT-Live settings: engine, voice and video are fixed for a call and change only between calls.
  const engine = find('.engine'), liveVoice = find('.live-voice'), liveVideo = find('.live-video'), liveNote = find('.live-note');
  const liveKey = 'voice.live';
  const videoCapable = screenShareSupported(window) || cameraSupported(window);
  let liveInfo = null, liveCost = '', liveAvailable = false, liveLoaded = 0, rtcOffered = false;
  let savedLive;
  try { savedLive = JSON.parse(window.localStorage.getItem(liveKey)); } catch { /* Private WebView */ }
  engine.value = savedLive?.engine === 'live' ? 'live' : 'std';
  liveVideo.checked = savedLive?.video === true;
  liveVideo.parentElement.hidden = !videoCapable;
  const reasons = {
    key: t('GPT-Live is not configured on the server.'),
    brain: t('GPT-Live needs the fast voice brain on the server (VOICE_FAST_BRAIN=1).'),
  };
  function saveLive() {
    try { window.localStorage.setItem(liveKey, JSON.stringify({ engine: engine.value, voice: liveVoice.value, video: liveVideo.checked })); } catch { /* Session only */ }
  }
  function fillVoices(info) {
    liveVoice.replaceChildren();
    const groups = new Map();
    for (const v of info.voices || []) {
      if (!groups.has(v.group)) groups.set(v.group, Object.assign(document.createElement('optgroup'), { label: v.group }));
      groups.get(v.group).append(new Option(v.id, v.id));
    }
    liveVoice.append(...groups.values());
    liveVoice.value = [...liveVoice.options].some(o => o.value === savedLive?.voice) ? savedLive.voice : info.voice;
  }
  async function loadLive() {
    liveLoaded = Date.now();
    try {
      const info = await api(`${endpoint}/live`);
      if (disposed) return;
      liveInfo = info;
      if (info.available) fillVoices(info);
      liveUsage(info);
    } catch { liveInfo = null; liveLoaded = 0; }
    controls();
  }
  function liveUsage(info) {
    if (!info || !Number.isFinite(info.spentUsd)) return;
    liveCost = t('Today: ${spent} of ${limit}', { spent: info.spentUsd.toFixed(2), limit: info.dailyLimitUsd });
    if (!disposed) controls();
  }
  const leaderOnly = () => targets.length === 1 && targets[0] === moderator;
  function syncLive() {
    find('.live-setting').hidden = !liveAvailable;
    if (voice.active) return;
    const wanted = liveAvailable && engine.value === 'live';
    const usable = wanted && liveInfo?.available === true && leaderOnly();
    voice.useLive(usable, { voice: liveVoice.value, video: liveVideo.checked && videoCapable });
    if (!usable && !voice.liveEnabled && rtcOffered) voice.useRtc(true);
    for (const el of find('.live-setting').querySelectorAll('.live-only')) el.hidden = !wanted || liveInfo?.available !== true || (el.contains(liveVideo) && !videoCapable);
    liveNote.textContent = !wanted ? ''
      : liveInfo === null ? t('Loading GPT-Live…')
      : !liveInfo.available ? reasons[liveInfo.reason] || t('GPT-Live is unavailable.')
      : !leaderOnly() ? t('GPT-Live talks to the orchestrator only. Pick the Orchestrator as the participant.')
      : !videoCapable ? t('This WebView cannot capture the screen or camera: voice only.')
      : liveCost;
  }
  engine.onchange = liveVoice.onchange = liveVideo.onchange = () => { saveLive(); controls(); };
  async function share(kind) {
    const session = voice.live;
    if (!session?.open) return;
    try { if (session.sharing === kind) await session.stopVideo(); else await session.startVideo(kind); }
    catch (error) {
      const message = error?.name === 'NotAllowedError' ? t('Permission was not granted.') : t('Could not start sharing in this app.');
      playbackOptions().error(message);
    }
    controls();
  }
  find('.share-screen').onclick = () => share('screen');
  find('.share-camera').onclick = () => share('camera');
  function controls() {
    // While a call is live, ask before Telegram closes the app (a swipe or the close button).
    try { voice.active ? tg?.enableClosingConfirmation?.() : tg?.disableClosingConfirmation?.(); } catch { /* Old client */ }
    const valid = ready && validTargets(targets, names);
    find('.pause-setting').hidden = !voice.rtcEnabled && !serverSpeech;
    find('.radio').hidden = !voice.rtcEnabled || targets.length !== 1 || targets[0] !== moderator;
    syncLive();
    const live = voice.liveEnabled;
    panel.classList.toggle('live-mode', live);
    find('.std-voice').hidden = live || (liveAvailable && engine.value === 'live' && liveInfo?.available === true);
    for (const el of [engine, liveVoice, liveVideo]) el.disabled = voice.active;
    const notice = find('.fish-notice');
    const neural = find('.neural');
    notice.hidden = live || !isFishVoice(neural.value);
    quickSpeed.value = speed.value;
    quickSpeed.parentElement.hidden = live;
    find('.voice-name').textContent = live ? `${liveVoice.value || t('Voice')} · GPT-Live` : `${neural.selectedOptions[0].textContent} · ${find('.speed').value}×`;
    find('.speaker').parentElement.hidden = voice.rtcEnabled || !voice.canSpeak;
    neural.parentElement.hidden = false;
    find('.provider').textContent = live ? `${t('GPT-Live · full-duplex voice. Audio goes to OpenAI. Use headphones.')} ${liveCost}`.trim() : !notice.hidden ? t('The text to speak is sent to Fish Audio. You can choose local Piper in the settings.')
      : voice.fallback ? t('Simplified mode: two-way audio is unavailable.')
      : voice.rtcEnabled ? t('WebRTC · server-side recognition and speech.')
      : serverSpeech ? t('Microphone → Groq Whisper. Phrases are sent after a pause.') : '';
    toggle.hidden = voice.active && !voice.paused;
    toggle.disabled = !valid || !voice.supported || hidden();
    const startText = voice.paused ? t('Resume') : t('Start call');
    const backgroundText = voice.listening && inBackground() ? t(' · microphone in background') : '';
    if (toggle.textContent !== startText + backgroundText) {
      toggle.innerHTML = icon('mic') + startText + `<span>${backgroundText}</span>`;
    }
    panel.classList.toggle('mic-off', voice.active && voice.muted && !voice.paused);
    panel.classList.toggle('listening', voice.listening);
    panel.classList.toggle('in-background', inBackground() && voice.listening);
    for (const root of [panel, mini]) {
      const mute = root.querySelector('.mute');
      mute.hidden = !voice.active || (voice.paused && root === panel);
      mute.disabled = hidden() || (voice.paused && !valid);
      const mode = voice.paused ? 'resume' : voice.muted ? 'muted' : 'mic';
      if (mute.dataset.mode !== mode) {
        mute.dataset.mode = mode;
        mute.innerHTML = mode === 'resume' ? t('Resume') : icon(mode);
      }
      mute.classList.toggle('off', voice.muted);
      mute.classList.toggle('pending', !voice.paused && !voice.muted && !voice.listening);
      mute.title = replaying ? t('Stop replay') : voice.paused ? t('Resume') : voice.muted ? t('Turn on the microphone') : t('Turn off the microphone');
      mute.setAttribute('aria-label', mute.title);
      if (voice.paused || replaying) mute.removeAttribute('aria-pressed');
      else mute.setAttribute('aria-pressed', String(voice.muted));
      root.querySelector('.stop').hidden = !voice.active;
    }
    interrupt.hidden = live || !voice.active || voice.paused || !(voice.canSpeak || replyingNow);
    const session = live && voice.active ? voice.live : null;
    for (const [kind, supported] of [['screen', screenShareSupported(window)], ['camera', cameraSupported(window)]]) {
      const button = find(`.share-${kind}`);
      button.hidden = !(session?.open && session.video && supported);
      button.setAttribute('aria-pressed', String(session?.sharing === kind));
      button.classList.toggle('off', session?.sharing === kind);
    }
    // The way to cut in is prominent exactly while the assistant is answering.
    panel.classList.toggle('replying-now', replyingNow && !interrupt.hidden);
    attach.hidden = !leaderOnly();
    attach.disabled = !valid;
    find('form button').disabled = !valid;
    add.disabled = !valid || targets.length >= Math.min(4, names.size);
  }
  function change(ids) {
    generation++;
    disconnect();
    clearTimeout(timer);
    turns.reset();
    read = watermark();
    ready = false;
    voice.stop();
    discardFiles();
    targets = ids;
    log.replaceChildren(visual);
    input.value = '';
    render();
    poll();
  }
  function render() {
    const leader = targets.length === 1 && targets[0] === moderator;
    panel.classList.toggle('leader', leader);
    find('.home').disabled = leader;
    find('.call-title small').textContent = leader ? t('Main console') : t('To the Orchestrator');
    find('.call-title strong').textContent = targets.length > 1 ? t('Meeting · {n}', { n: targets.length }) : names.get(targets[0]) || t('Choose a session');
    participants.replaceChildren();
    targets.forEach((id, i) => {
      const row = document.createElement('div');
      const select = document.createElement('select');
      select.setAttribute('aria-label', t('Participant {n}', { n: i + 1 }));
      if (!names.has(id)) select.add(new Option(t('Choose a session'), ''));
      for (const [key, name] of names) {
        if (key === id || !targets.includes(key)) select.add(new Option(name, key));
      }
      select.value = names.has(id) ? id : '';
      select.onchange = () => change(targets.map((v, j) => i === j ? select.value : v));
      row.append(select);
      if (targets.length > 1) {
        const remove = document.createElement('button');
        remove.textContent = '×';
        remove.setAttribute('aria-label', t('Remove participant {n}', { n: i + 1 }));
        remove.onclick = () => change(targets.filter(v => v !== id));
        row.append(remove);
      }
      participants.append(row);
    });
    find('.meeting').textContent = targets.length > 1 ? t('Meeting · the moderator will receive the replies for a summary.') : '';
    controls();
  }
  function append(name, text) {
    const item = document.createElement('div');
    if (name === t('Me')) item.className = 'outgoing';
    const author = document.createElement('strong');
    author.textContent = name;
    const content = document.createElement('div');
    content.className = 'kbody';
    const row = karaokeRow(content, log);
    row.set(text || '');
    const head = document.createElement('header');
    head.append(author, replayButton(api, () => row.text, playbackOptions));
    item.append(head, content);
    log.append(item);
    if (log.childElementCount > 61) visual.nextElementSibling.remove();
    log.scrollTop = log.scrollHeight;
    const render = value => {
      row.set(value);
      // While the voice is being followed the view scrolls to the spoken word, not to the end of the stream.
      if (!row.active) log.scrollTop = log.scrollHeight;
    };
    render.karaoke = row.karaoke;
    render.interrupted = () => { const mark = ` · ${t('interrupted')}`; if (row.text && !row.text.endsWith(mark)) row.set(row.text + mark); };
    return render;
  }
  async function send(text) {
    if (!ready || disposed || !text || !validTargets(targets, names)) return;
    if (tray.failed) {
      input.value = [text, input.value].filter(Boolean).join(' ');
      return playbackOptions().error(t('Remove or retry the files that failed'));
    }
    if (tray.busy) {
      waiting = [waiting, text].filter(Boolean).join(' ');
      return playbackOptions().error(t('Wait for the upload to finish'));
    }
    // Claim this batch synchronously: another speech final can arrive before the POST returns.
    const attachments = tray.ids();
    const namesSent = tray.ready.map(item => item.name);
    if (attachments.length) tray.clear();
    const turn = generation;
    stopReplay();
    voice.interrupt(true);
    const latest = ++seq;
    requestId = callId && targets.length === 1 ? window.crypto.randomUUID() : null;
    turns.select(requestId);
    append(t('Me'), namesSent.length ? `${text} · 📎 ${namesSent.join(', ')}` : text);
    try {
      const result = await api(endpoint, { targets, text, callId, seq:latest, requestId, attachments });
      if (!result.ok || (attachments.length && result.superseded)) throw new Error();
      if (result.event && !disposed && generation === turn && seq === latest) deliver(result.event);
    } catch {
      if (disposed || generation !== turn || (seq !== latest && !attachments.length)) return;
      if (!attachments.length) voice.stop();
      append(t('Error'), t('Sending was not confirmed. Check the session before retrying.') + (attachments.length ? ' ' + t('Attach the files again before retrying.') : ''));
      if (!input.value) input.value = text;
    }
  }
  function deliver(event) {
    const { target } = event;
    const selected = validTargets(targets, names) && (targets.includes(target) || (targets.length > 1 && target === moderator));
    turns.update(event, selected ? names.get(target) : null, target === moderator ? 0 : targets.indexOf(target) + 1);
  }
  function disconnect() {
    clearTimeout(retry);
    retry = null;
    controller?.abort();
    controller = null;
  }
  async function connect() {
    retry = null;
    if (!ready || disposed || controller || !window.AbortController) return;
    controller = new AbortController();
    const { signal } = controller;
    try { await readStream(api, signal, deliver); }
    catch { /* Polling continues independently. */ }
    if (!signal.aborted) {
      disconnect();
      retry = setTimeout(connect, 5000);
    }
  }
  const mode = find('.soul-mode');
  const modeStatus = find('.soul-setting small');
  let savedMode, modeRevision = 0;
  mode.onchange = async () => {
    mode.disabled = true;
    modeStatus.textContent = t('Saving…');
    try {
      const result = await api(`${endpoint}/mode`, {mode:mode.value});
      if (result.soulMode !== mode.value) throw Error();
      savedMode = result.soulMode;
      modeStatus.textContent = t('Saved');
    } catch {
      mode.value = savedMode;
      modeStatus.textContent = t('Could not save the style');
    } finally {
      modeRevision++;
      mode.disabled = false;
    }
  };
  let pollFailures = 0;
  async function poll() {
    const epoch = generation;
    try {
      const revision = modeRevision;
      const data = await api(endpoint);
      if (disposed || epoch !== generation) return;
      if (data.enabled === undefined) throw new Error();
      if (!data.enabled) {
        disconnect();
        ready = false;
        voice.stop();
        connection.textContent = t('The orchestrator is disabled. Reopen the panel after it is enabled.');
        return;
      }
      pollFailures = 0;
      const updated = new Map([[moderator, t('Orchestrator')]]);
      for (const s of data.sessions) updated.set(s.id, `${s.title || s.id} · ${s.project} / ${s.agent}${s.running ? t(' · working') : ''}`);
      const available = data.rtc === true && voice.supportsRtc;
      rtcOffered = available;
      liveAvailable = data.live === true && voice.supportsLive;
      if (liveAvailable && (!liveInfo || (!liveInfo.available && Date.now() - liveLoaded > 30000)) && Date.now() - liveLoaded > 5000) loadLive();
      if (!liveAvailable && voice.liveEnabled) { voice.stop(); voice.useLive(false); }
      if (available && !voice.active) voice.useRtc(true);
      if (!mode.disabled && revision === modeRevision && ['work','chill'].includes(data.soulMode)) {
        find('.soul-setting').hidden = false;
        mode.value = savedMode = data.soulMode;
      }
      playback.setFish(data.fish === true, data.fishStreet === true);
      if (!available && voice.rtcEnabled) {
        voice.stop();
        voice.useRtc(false);
        if (disposed) return;
      }
      serverSpeech = voice.useServer(data.serverSpeech);
      if (!ready && !voice.active && voice.supported) find('.state').textContent = t('Microphone is off');
      ready = true;
      connection.textContent = '';
      if (updated.size !== names.size || [...updated].some(([key, value]) => names.get(key) !== value)) {
        names = updated;
        if (voice.active && targets.some(id => !names.has(id))) voice.stop(t('The session is unavailable. Choose another.'));
        render();
      }
      if (disposed) return;
      controls();
      if (!controller && !retry) connect();
      for (const event of read(data.events, targets)) deliver({ ...event, done:true });
    } catch (error) {
      if (disposed || epoch !== generation) return;
      // A missed HTTP snapshot does not imply the media connection has died.
      if (error?.status === 401 || ++pollFailures >= 3 || !voice.active) {
        ready = false;
        if (error?.status === 401) voice.stop(t('Session ended'));
        else if (voice.active) voice.pause(t('No connection'));
        else controls();
      }
      connection.textContent = t('No connection to the orchestrator. Retrying…');
    }
    if (!disposed) timer = setTimeout(poll, ready ? 2000 : 5000);
  }
  const external = find('.external');
  let handoff, expires = 0;
  external.hidden = !tg?.openLink;
  external.onclick = async () => {
    if (handoff && Date.now() < expires) {
      voice.stop();
      tg.openLink(handoff, { try_instant_view:false });
      handoff = null;
      external.innerHTML = icon('external');
      return;
    }
    external.disabled = true;
    try {
      const { ticket } = await api('/api/orchestra/ticket', {});
      if (!ticket || disposed) throw Error();
      handoff = new URL(`./call.html#${ticket}`, import.meta.url).href;
      expires = Date.now()+55000;
      external.textContent = t('Go ↗');
    } catch { external.textContent = t('Retry ↗'); }
    finally { external.disabled = false; }
  };
  function home() {
    if (targets.length === 1 && targets[0] === moderator) return;
    showSettings(false);
    change([moderator]);
  }
  find('.home').onclick = home;
  panel.addEventListener('click', event => {
    if (event.target.closest('button, label')) {
      try { tg?.HapticFeedback?.impactOccurred('light'); } catch {}
    }
  });
  add.onclick = () => { showSettings(true); change([...targets, '']); };
  toggle.onclick = () => {
    if (!disposed && ready && validTargets(targets, names)) {
      stopReplay();
      callId ||= window.crypto?.randomUUID?.();
      voice.radio(radioChoice.checked, targets);
      voice.start();
    }
  };
  for (const root of [panel, mini]) {
    root.querySelector('.mute').onclick = () => {
      if (replaying) { stopReplay(); return; }
      if (voice.paused) toggle.onclick(); else voice.toggleMute();
    };
    root.querySelector('.stop').onclick = () => voice.stop();
  }
  mini.querySelector('.open').onclick = reopen;
  interrupt.onclick = () => { stopReplay(); voice.interrupt(); };
  find('form').onsubmit = e => {
    e.preventDefault();
    const text = input.value.trim();
    input.value = '';
    send(text);
  };
  find('.state').textContent = !voice.supported ? t('Recognition is unavailable. Use text.') : !voice.canSpeak ? t('No speech output · replies will appear as text.') : t('Microphone is off');
  controls();
  poll();
  // Minimising or hiding only updates the indicator. Telegram may still shrink the sheet from the header;
  // swipes inside the content stay disabled so a gesture cannot collapse a live call.
  function visibility() {
    if (!inBackground()) voice.filePicker(false);
    tg?.disableVerticalSwipes?.(); controls();
  }
  const deactivate = () => { deactivated = true; visibility(); };
  const activate = () => { deactivated = false; visibility(); };
  document.addEventListener('visibilitychange', visibility);
  tg?.onEvent?.('deactivated', deactivate);
  tg?.onEvent?.('activated', activate);
  function dispose() {
    if (disposed) return;
    disposed = true;
    discardFiles();
    stopReplay();
    clearTimeout(errorTimer);
    disconnect();
    clearTimeout(timer);
    voice.stop();
    document.removeEventListener('visibilitychange', visibility);
    tg?.offEvent?.('deactivated', deactivate);
    tg?.offEvent?.('activated', activate);
    playback?.dispose();
    mini.remove();
    panel.remove();
  }
  return {
    home, holdPlayback,
    get active() { return voice.active; },
    minimize() {
      if (disposed || !voice.active || minimized) return;
      showSettings(false);
      minimized = true;
      panel.remove();
      document.body.append(mini);
    },
    restore(body) {
      if (disposed) return;
      minimized = false;
      mini.remove();
      body.append(panel);
      log.scrollTop = log.scrollHeight;
    },
    dispose,
  };
}
