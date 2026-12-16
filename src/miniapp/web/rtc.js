import { t } from './i18n.js';

const endpoint = '/api/orchestra/rtc';

export const isFishVoice = voice => voice === 'fish' || voice === 'fish-street';

export function rtcVoice(saved, fishAvailable) {
  if (saved === 'dmitri' || saved === 'irina') return saved;
  if (fishAvailable && isFishVoice(saved)) return saved;
  return fishAvailable ? 'fish' : 'dmitri';
}

export function rtcSupported(browser) {
  return !!(browser.RTCPeerConnection && browser.navigator?.mediaDevices?.getUserMedia && browser.Audio);
}

// One lifetime per call. Signalling is non-trickle: the POST includes all host candidates.
export function rtcClient(browser, api, { ready, transcript, phase = () => {}, chunk = () => {}, availability = () => {}, failed, voice, bargeEnabled = true }) {
  let pc, channel, stream, track, audio, timer, finishIce, rtcId, disconnectTimer, trackTimer;
  let disconnected = false;
  const lost = () => fail({name:'ConnectionLost'});
  const lostTrack = () => fail({name:'TrackEnded'});
  const issue = () => disconnected ? t('Restoring the connection…') : track?.muted && !muted ? t('Microphone paused by the system') : '';
  const publish = () => { if (!closed && open) availability(issue()); };
  let closed = false, offered = false, muted = false, open = false;

  function close() {
    if (closed) return;
    closed = true;
    open = false;
    clearTimeout(timer);
    clearTimeout(disconnectTimer);
    clearTimeout(trackTimer);
    finishIce?.();
    stream?.getTracks().forEach(track => track.stop());
    channel?.close();
    pc?.close();
    if (audio) {
      audio.pause();
      audio.srcObject = null;
    }
    if (offered) closeRemote();
  }
  async function closeRemote() {
    try { await api(`${endpoint}/close`, rtcId ? {rtcId} : {}, {keepalive:true}); } catch { /* Local resources are already released. */ }
  }
  function fail(error) {
    if (closed) return;
    close();
    failed(error);
  }
  function send(message) {
    if (!open) return false;
    try {
      channel.send(JSON.stringify(message));
      return true;
    } catch (error) { fail(error); return false; }
  }
  function mute(value) {
    muted = value;
    for (const track of stream?.getAudioTracks() || []) track.enabled = !muted;
    send({ type:'mute', muted });
    if (track) trackState();
  }
  function barge(enabled) {
    bargeEnabled = enabled;
    return send({ type:'barge', enabled });
  }
  function receive({ data }) {
    if (!open || disconnected) return;
    let event;
    try { event = JSON.parse(data); } catch { return; }
    if (event?.type === 'error') return fail();
    if (event?.type === 'phase') return phase(event.phase);
    if (event?.type === 'phrase') return Number.isInteger(event.index) && Number.isFinite(event.ms) ? chunk(event) : undefined;
    if (muted || track?.muted) return;
    // Voice activity is provisional. Only a transcript commits an interruption.
    if (event?.type === 'speaking') return phase('paused');
    if (event?.type === 'transcript' && typeof event.text === 'string' && event.text.trim()) transcript(event.text.trim());
  }
  function trackState() {
    if (closed) return;
    if (!track || track.readyState === 'ended') return lostTrack();
    clearTimeout(trackTimer);
    if (track.muted && !muted) trackTimer = setTimeout(lostTrack, 6000);
    publish();
  }
  function connectionState() {
    if (closed) return;
    const states = [pc.connectionState, pc.iceConnectionState];
    if (states.some(s => s === 'failed' || s === 'closed')) return lost();
    // ICE disconnected can recover without a new permission prompt or offer.
    const interrupted = states.includes('disconnected');
    if (disconnected === interrupted) return;
    disconnected = interrupted;
    clearTimeout(disconnectTimer);
    if (disconnected) disconnectTimer = setTimeout(lost, 3000);
    publish();
  }
  async function connect() {
    timer = setTimeout(() => fail({name:'PermissionTimeout'}), 30000); // an unanswered prompt: never re-prompt on our own
    stream = await browser.navigator.mediaDevices.getUserMedia({
      audio:{ echoCancellation:true, noiseSuppression:true, autoGainControl:true }, video:false,
    });
    if (closed) return stream.getTracks().forEach(track => track.stop());
    clearTimeout(timer);
    timer = setTimeout(fail, 12000);
    pc = new browser.RTCPeerConnection({ iceServers:[] });
    [track] = stream.getAudioTracks();
    if (!track || track.readyState === 'ended') return lostTrack();
    track.enabled = !muted;
    track.onended = lostTrack;
    track.onmute = track.onunmute = trackState;
    trackState();
    pc.addTransceiver(track, { direction:'sendrecv', streams:[stream] });
    audio = new browser.Audio();
    audio.autoplay = true;
    pc.ontrack = event => {
      if (closed || event.track.kind !== 'audio') return;
      event.track.onended = lost;
      audio.srcObject = event.streams[0] || new browser.MediaStream([event.track]);
      audio.play().catch(fail);
    };
    pc.onconnectionstatechange = pc.oniceconnectionstatechange = connectionState;
    channel = pc.createDataChannel('voice');
    channel.onerror = channel.onclose = lost;
    channel.onmessage = receive;
    channel.onopen = () => {
      if (closed) return;
      clearTimeout(timer);
      open = true;
      if (!barge(bargeEnabled)) return;
      if (muted && !send({ type:'mute', muted })) return;
      ready(issue());
    };
    const offer = await pc.createOffer();
    if (closed) return;
    await pc.setLocalDescription(offer);
    if (closed) return;
    if (pc.iceGatheringState !== 'complete') {
      await new Promise(resolve => {
        finishIce = resolve;
        pc.onicegatheringstatechange = () => { if (pc.iceGatheringState === 'complete') resolve(); };
      });
    }
    if (closed) return;
    // A rejected offer (notably 409) can belong to another tab. Only a successful
    // answer grants ownership; let a pending POST finish even after local stop.
    const answer = await api(endpoint, { type:'offer', sdp:pc.localDescription.sdp, ...(voice ? {voice} : {}) });
    if (answer?.type !== 'answer' || typeof answer.sdp !== 'string' || !answer.sdp.trim()) throw Error('Invalid RTC answer');
    rtcId = answer.rtcId;
    offered = true;
    if (closed) return closeRemote();
    await pc.setRemoteDescription({ type:'answer', sdp:answer.sdp });
  }
  return {
    start() { connect().catch(fail); }, close, mute, barge,
    vad: silenceMs => send({ type:'vad', silenceMs }),
    get open() { return open; },
    say: (text, rate, voice, id) => send({ type:'say', text, rate, voice, ...(Number.isInteger(id) ? { id } : {}) }),
    radio: (enabled, targets, rate, voice) => send({ type:'radio', targets, enabled, rate, voice }),
    interrupt: () => send({ type:'interrupt' }),
  };
}
