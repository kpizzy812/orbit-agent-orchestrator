import { t } from './i18n.js';

// GPT-Live client: one WebRTC connection straight to OpenAI (audio both ways, optional video up).
// The API key never reaches the browser: the SDP offer goes through the bot, which adds it server-side.
// GPT-Live is only the voice. When it delegates ("session.delegation.created"), the request is rebuilt from the
// transcript, answered by the orchestrator on the server and spoken back through "session.commentary.append".
const endpoint = '/api/orchestra/live';

export const liveSupported = browser => !!(browser.RTCPeerConnection && browser.navigator?.mediaDevices?.getUserMedia && browser.Audio);
// Honest feature detection: Telegram's WebViews usually lack getDisplayMedia, and a camera may still be refused.
export const screenShareSupported = browser => typeof browser.navigator?.mediaDevices?.getDisplayMedia === 'function';
export const cameraSupported = browser => typeof browser.navigator?.mediaDevices?.getUserMedia === 'function';

// Transcript deltas carry no turn ids, only start/end milliseconds from the session start.
export function liveTranscript() {
  const deltas = [];
  let mark = -1; // where the previous delegation was created: later words belong to the next request
  return {
    add(role, text, start, end) {
      if (typeof text !== 'string' || !text) return;
      deltas.push({ role, text, start: Number.isFinite(start) ? start : -1, end: Number.isFinite(end) ? end : -1 });
      if (deltas.length > 600) deltas.splice(0, deltas.length - 600);
    },
    // The owner's words that led to a delegation created at `offset` ms: everything said after the
    // assistant's last words that ended before it, up to the delegation (plus a little late transcription).
    request(offset, limit = 1500) {
      const users = deltas.filter(d => d.role === 'user');
      const at = Number.isFinite(offset) ? offset : users.reduce((m, d) => Math.max(m, d.end), -1);
      const since = deltas.reduce((m, d) => d.role === 'assistant' && d.end >= 0 && d.end <= at ? Math.max(m, d.end) : m, -1);
      const inTurn = d => d.start < 0 || (d.start >= since - 200 && d.start <= at + 1500);
      let mine = users.filter(d => inTurn(d) && (d.start < 0 || d.start >= mark));
      if (!mine.length) mine = users.filter(inTurn); // the same words asked again: answer them again
      if (!mine.length) mine = users.slice(-3);
      if (Number.isFinite(offset)) mark = Math.max(mark, offset);
      const text = mine.map(d => d.text).join('').replace(/\s+/g, ' ').trim();
      return text.length > limit ? text.slice(-limit) : text;
    },
  };
}

// Groups streamed deltas into chat rows: a new row whenever the speaker changes.
export function liveRows(open) {
  let role = null, text = '', render = null;
  return {
    push(next, delta) {
      if (typeof delta !== 'string' || !delta) return;
      if (next !== role || !render) { role = next; text = ''; render = open(next); }
      text += delta;
      render(text.replace(/^\s+/, ''));
    },
    reset() { role = null; text = ''; render = null; },
  };
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

export function liveClient(browser, api, { voice, video = false, fileTurn, ready, row, phase = () => {}, failed, usage = () => {}, settleMs = 700, nudgeMs = 6000, beatMs = 30000 }) {
  let pc, channel, stream, track, audio, videoTx, shared, id, deadlineTimer, beatTimer, ackTimer, closeTimer, speakTimer;
  let closed = false, open = false, muted = false, offered = false, seconds = 0, sharing = null, latest = null, ended = false;
  const transcript = liveTranscript();
  const rows = liveRows(row);
  const uuid = () => browser.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(16).slice(2)}`;

  function send(type, fields = {}) {
    if (!open) return false;
    try { channel.send(JSON.stringify({ type, event_id: uuid(), ...fields })); return true; } catch { return false; }
  }
  function endRemote() {
    if (!id || ended) return;
    ended = true;
    api(`${endpoint}/end`, { id }, { keepalive: true }).then(info => usage(info), () => {});
  }
  function release() {
    clearTimeout(deadlineTimer); clearInterval(beatTimer); clearTimeout(ackTimer); clearTimeout(speakTimer);
    stream?.getTracks().forEach(item => item.stop());
    shared?.getTracks().forEach(item => item.stop());
    shared = null; sharing = null;
    if (audio) { audio.pause(); audio.srcObject = null; }
    open = false;
  }
  function teardown() {
    try { channel?.close(); } catch { /* already closed */ }
    try { pc?.close(); } catch { /* already closed */ }
  }
  function close() {
    if (closed) return;
    send('session.close'); // graceful: the microphone and speaker stop now, the transport right after the message left
    closed = true;
    release();
    endRemote();
    closeTimer = setTimeout(teardown, 600);
  }
  function fail(error) {
    if (closed) return;
    close();
    failed(error);
  }
  function limit(message) {
    if (closed) return;
    close();
    failed({ name: 'LimitReached', message });
  }

  function say(role) {
    if (role !== 'assistant') return;
    phase('speaking');
    clearTimeout(speakTimer);
    speakTimer = setTimeout(() => { if (!closed && !latest) phase('listening'); }, 1800);
  }

  // Live may answer directly instead of delegating. In both cases send only the
  // new user transcript to the file-capable call lane, at most once per turn.
  let userText = '', handledFile = false;
  function flushFile() {
    if (userText.trim() && fileTurn?.(userText.trim())) handledFile = true;
    userText = '';
    return handledFile;
  }
  async function delegation(event) {
    const delegationId = event.delegation?.id;
    if (event.delegation?.target !== 'client' || typeof delegationId !== 'string') return;
    latest = delegationId;
    phase('thinking');
    await wait(settleMs); // late transcript deltas for the last words
    if (closed) return;
    const text = transcript.request(event.offset_ms);
    if (!text) {
      send('session.commentary.append', { delegation_id: delegationId, content: t('The request text was not captured. Ask the owner to repeat it.') });
      if (latest === delegationId) { latest = null; phase('listening'); }
      return;
    }
    // A file needs the normal call lane with file access, not the text-only fast brain.
    if (flushFile()) {
      if (latest === delegationId) { latest = null; phase('listening'); }
      return;
    }
    clearTimeout(ackTimer);
    ackTimer = setTimeout(() => {
      if (latest === delegationId) send('session.commentary.append', { delegation_id: delegationId, content: t('The orchestrator is still working on it.') });
    }, nudgeMs);
    let result;
    try { result = await api(`${endpoint}/ask`, { id, text }); }
    catch (error) { result = error?.status === 409 ? { stop: true } : { failed: true, text: t('The orchestrator is unavailable. Try again.') }; }
    clearTimeout(ackTimer);
    if (closed) return;
    if (result?.stop) return limit(t('GPT-Live limit reached'));
    const current = latest === delegationId;
    if (current) latest = null;
    const content = String(result?.text || '').slice(0, 500);
    if (!content) return;
    // A newer request replaced this one: give the answer as silent context instead of speaking over the new topic.
    if (current) send('session.commentary.append', { delegation_id: delegationId, content });
    else send('session.thinking.append', { delegation_id: null, content: t('Earlier orchestrator answer: {text}', { text: content }) });
    if (current) phase('speaking');
  }

  function receive({ data }) {
    if (closed) return;
    let event;
    try { event = JSON.parse(data); } catch { return; }
    switch (event?.type) {
      case 'session.started':
        open = true;
        ready();
        return;
      case 'session.input_transcript.delta':
        handledFile = false;
        userText = (userText + (event.delta || '')).slice(-1500);
        transcript.add('user', event.delta, event.start_ms, event.end_ms);
        rows.push('user', event.delta);
        return;
      case 'session.output_transcript.delta':
        flushFile();
        transcript.add('assistant', event.delta, event.start_ms, event.end_ms);
        rows.push('assistant', event.delta);
        say('assistant');
        return;
      case 'session.delegation.created':
        delegation(event).catch(fail);
        return;
      case 'session.usage.updated':
        if (Number.isFinite(event.usage?.seconds)) seconds = event.usage.seconds;
        return;
      case 'session.closed':
        if (!closed) fail({ name: event.reason === 'expired' ? 'LimitReached' : 'ConnectionLost' });
        return;
      case 'error':
        // Non-fatal errors (for example a rejected context update) keep the call alive.
        if (event.error?.type === 'server_error') fail({ name: 'ConnectionLost' });
        return;
      default:
    }
  }

  async function connect() {
    stream = await browser.navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false });
    if (closed) return stream.getTracks().forEach(item => item.stop());
    [track] = stream.getAudioTracks();
    if (!track) return fail({ name: 'TrackEnded' });
    track.enabled = !muted;
    track.onended = () => fail({ name: 'TrackEnded' });
    pc = new browser.RTCPeerConnection();
    pc.addTrack(track, stream);
    if (video) videoTx = pc.addTransceiver('video', { direction: 'sendonly' }); // negotiated now, camera stays off until asked
    audio = new browser.Audio();
    audio.autoplay = true;
    pc.ontrack = event => {
      if (closed || event.track.kind !== 'audio') return;
      audio.srcObject = event.streams?.[0] || new browser.MediaStream([event.track]);
      audio.play().catch(() => fail({ name: 'PlaybackBlocked' }));
    };
    pc.onconnectionstatechange = () => { if (['failed', 'closed'].includes(pc.connectionState)) fail({ name: 'ConnectionLost' }); };
    channel = pc.createDataChannel('oai-events');
    channel.onmessage = receive;
    channel.onclose = () => { if (!closed && open) fail({ name: 'ConnectionLost' }); };
    await pc.setLocalDescription(await pc.createOffer());
    if (closed) return;
    if (pc.iceGatheringState !== 'complete') {
      await new Promise(resolve => {
        const done = () => { if (pc.iceGatheringState === 'complete') resolve(); };
        pc.onicegatheringstatechange = done;
        setTimeout(resolve, 6000);
      });
    }
    if (closed) return;
    const answer = await api(`${endpoint}/session`, { sdp: pc.localDescription.sdp, voice, video });
    if (typeof answer?.sdp !== 'string' || typeof answer.id !== 'string') throw Error('Invalid GPT-Live answer');
    id = answer.id;
    offered = true;
    usage(answer);
    if (closed) return endRemote();
    await pc.setRemoteDescription({ type: 'answer', sdp: answer.sdp });
    deadlineTimer = setTimeout(() => limit(t('GPT-Live time limit reached')), Math.max(1000, answer.deadlineMs || 60000));
    beatTimer = setInterval(async () => {
      try {
        const info = await api(`${endpoint}/beat`, { id, seconds });
        usage(info);
        if (info?.stop) limit(t('GPT-Live limit reached'));
      } catch (error) { if (error?.status === 409 || error?.status === 401) fail({ name: 'ConnectionLost' }); }
    }, beatMs);
  }

  async function startVideo(kind) {
    if (!open || !videoTx || videoTx.currentDirection !== 'sendonly') throw Object.assign(Error('video unavailable'), { name: 'VideoUnavailable' });
    await stopVideo(false);
    const devices = browser.navigator.mediaDevices;
    const media = kind === 'screen' ? await devices.getDisplayMedia({ video: true, audio: false }) : await devices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
    const [frames] = media.getVideoTracks();
    if (closed || !frames) { media.getTracks().forEach(item => item.stop()); return; }
    shared = media;
    sharing = kind;
    frames.onended = () => stopVideo(true);
    await videoTx.sender.replaceTrack(frames);
    await api(`${endpoint}/video`, { id, on: true });
    send('session.thinking.append', { delegation_id: null, content: kind === 'screen' ? t('The owner started sharing their screen.') : t('The owner turned the camera on.') });
  }
  async function stopVideo(notify = true) {
    if (!sharing) return;
    const was = sharing;
    sharing = null;
    shared?.getTracks().forEach(item => item.stop());
    shared = null;
    try { await videoTx?.sender.replaceTrack(null); } catch { /* connection already gone */ }
    if (!closed) api(`${endpoint}/video`, { id, on: false }).catch(() => {});
    if (notify && !closed) send('session.thinking.append', { delegation_id: null, content: was === 'screen' ? t('The owner stopped sharing their screen.') : t('The owner turned the camera off.') });
  }

  return {
    start() { connect().catch(fail); },
    close,
    mute(value) {
      muted = value === true;
      if (track) track.enabled = !muted;
      send(muted ? 'session.input_audio.mute' : 'session.input_audio.unmute');
    },
    startVideo, stopVideo,
    get open() { return open; },
    get video() { return Boolean(videoTx && offered); },
    get sharing() { return sharing; },
    get sessionId() { return id; },
  };
}
