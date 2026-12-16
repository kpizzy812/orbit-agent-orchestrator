import { rtcVoice } from '../miniapp/web/rtc.js';
import { speechText } from './fish-tts.mjs';
import { data, t } from '../i18n.mjs';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { isIPv4 } from 'node:net';
import { fileURLToPath } from 'node:url';
import { shareWorkerCode } from './rtc-files.mjs';
import { createInterface } from 'node:readline';

const worker = fileURLToPath(new URL('./rtc/worker.py', import.meta.url));
const error = (status, message) => Object.assign(new Error(message), { status });

// The browser initiates ICE. Do not have a server-side ICE agent dial
// candidate addresses or look up mDNS names supplied by a browser.
export function audioOffer(input, fishAvailable = false) {
  const sdp = input?.sdp;
  if (input?.type !== 'offer' || typeof sdp !== 'string' || sdp.length > 56000 || /\r(?!\n)|\0/.test(sdp)) throw error(400, 'Invalid offer');
  const lines = sdp.split(/\r?\n/);
  const media = lines.filter(l => l.startsWith('m='));
  if (media.length !== 2 || !media.some(l => l.startsWith('m=audio ')) || !media.some(l => l.startsWith('m=application '))) throw error(400, 'Expected one audio track and a data channel');
  return { type:'offer', voice:rtcVoice(input.voice, fishAvailable), sdp:lines.filter(l => !/^a=(?:candidate:|end-of-candidates|remote-candidates:)/i.test(l)).join('\r\n') };
}

// A short acknowledgement is a valid standalone command, but during TTS it
// should not throw away the answer. Match the entire utterance, not a prefix.
const BACKCHANNEL = /^(?:(?:uh huh|mhm+|yeah|yes|ok|okay|u+h+|um+|hm+|mm+|ahem|cough|coughing|coughs|noise|sigh|silence)(?: |$)){1,3}$/u;
export function isBackchannel(text) {
  const normalized = text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim();
  return !normalized || data('voice.backchannel', BACKCHANNEL).test(normalized);
}

// One call per owner. The subprocess never inherits Telegram or speech API credentials.
export function createRtc({ python, espeak = '/usr/bin/espeak-ng', bind = '127.0.0.1', port = '24781', piperDir, transcribe, fish, handleVoice, launch = spawn, log = console.warn }) {
  if (!python || !transcribe || !isIPv4(bind) || bind === '0.0.0.0') return null;
  try {
    for (const bin of [python, espeak]) accessSync(bin, constants.X_OK);
    accessSync(worker, constants.R_OK);
    shareWorkerCode(log);
  } catch { return null; }
  let current, draining, starting, attempts = [];
  const recentNotices = new Map();
  function close(owner, rtcId) {
    if (current && (!owner || current.owner === owner) && (rtcId === undefined || rtcId === current.rtcId)) { current.stop(); recentNotices.clear(); }
    if (starting && (!owner || starting.owner === owner) && rtcId === undefined) starting = null;
  }
  function notify(text) {
    if (typeof text !== 'string' || !text.trim() || /\[QUIET\]/i.test(text)) return false;
    const answer = speechText(text, {limit:1500});
    if (!answer) return false;
    // The same background news must not be read out twice in one call.
    const key = answer.toLowerCase().replace(/\s+/g,' ').slice(0,200), at = Date.now();
    if (recentNotices.get(key) > at - 300000) return false;
    const spoken = current?.notify(answer) ?? false;
    if (spoken) {
      recentNotices.delete(key);
      recentNotices.set(key, at);
      if (recentNotices.size > 32) recentNotices.delete(recentNotices.keys().next().value);
    }
    return spoken;
  }
  async function offer(owner, input, valid) {
    const request = audioOffer(input, typeof fish === 'function');
    if (!valid()) throw error(401,'Session expired');
    const now = Date.now();
    attempts = attempts.filter(time => now - time < 60000);
    if (attempts.length >= 8) throw error(429, 'Too many calls');
    const previous = current || starting;
    if (previous && previous.owner !== owner && previous.valid()) throw error(409, 'Call in progress');
    attempts.push(now);
    // ICE uses a fixed UDP port. Fence late offers/closes and wait for the
    // previous process to release it, even after an explicit /close.
    const next = starting = {owner, valid};
    current?.stop();
    if (draining) await draining;
    if (next !== starting) throw error(409, 'Offer superseded');
    starting = null;
    if (!valid()) throw error(401,'Session expired');
    return new Promise((resolve, reject) => {
      const child = launch(python, ['-I', '-u', worker], {
        cwd:'/', env:{ PATH:'/usr/bin:/bin', LANG:'C.UTF-8', RTC_BIND_IP:bind, RTC_PORT:String(port), RTC_ESPEAK:espeak, RTC_PIPER_DIR:piperDir || '', OPENBLAS_NUM_THREADS:'1' },
        stdio:['pipe','pipe','ignore'],
      });
      let radio = false;
      const scope = randomUUID();
      const recent = new Map();
      const call = current = { owner, stop, scope, valid, rtcId:randomUUID(),
        claim(text) {
          const entry = recent.get(text);
          recent.delete(text);
          if (!valid() || !entry || entry.until <= Date.now()) return;
          return entry.tail || entry.stt ? {scope, ...(entry.tail ? {tail:entry.tail} : {}), ...(entry.stt ? {stt:entry.stt} : {})} : scope;
        },
        challenge(text) {
          if (!valid() || !child.stdin.writable) return false;
          const safe = speechText(text);
          if (!safe || safe.length > 1500) return false;
          return send({type:'private',text:safe});
        },
        notify(text) {
          return radio && valid() && !child.stdin.writableNeedDrain && send({type:'notify', text});
        },
      };
      const timeout = setTimeout(stop, 9000);
      const watchdog = setInterval(() => { if (!valid() || Date.now()-now >= 3600000) stop(); }, 1000);
      const lines = createInterface({input:child.stdout});
      let pending = 0, queue = Promise.resolve(), held = null, sttFailures = 0;
      function stop() {
        if (current !== call) return;
        current = null;
        clearTimeout(held?.timer);
        held = null;
        clearTimeout(timeout);
        clearInterval(watchdog);
        lines.close();
        if (child.pid && child.exitCode === null && !child.signalCode) {
          draining = new Promise(resolveExit => {
            const kill = setTimeout(() => child.kill('SIGKILL'), 1500);
            child.once('exit', () => { clearTimeout(kill); draining = null; resolveExit(); });
          });
        }
        try { child.stdin.end(); } catch { child.stdin.destroy(); }
        reject(error(503,'WebRTC unavailable'));
      }
      function send(message) {
        if (current !== call || !child.stdin.writable || child.stdin.destroyed || child.stdin.writableEnded) return false;
        try {
          child.stdin.write(JSON.stringify(message)+'\n', err => { if (err) stop(); });
          return true;
        } catch { stop(); return false; }
      }
      // Independent of ASR. Allow one interrupted request to finish in the
      // background, but never queue requests or forward superseded audio.
      let fishPending = 0, latestFish, fishReason;
      function fallback({id, reason}) {
        if (!id || id !== latestFish) return;
        latestFish = undefined;
        const code = ['worker_timeout','invalid_audio'].includes(reason) ? reason : fishReason;
        log(JSON.stringify({event:'voice.rtc.fish_to_piper', code:code || 'provider'}));
      }
      async function fishRequest({id, text, rate, voice = 'fish'}) {
        if (typeof id !== 'string' || !/^\d{1,16}$/.test(id)) return;
        latestFish = id;
        fishReason = !fish ? 'unavailable' : fishPending >= 2 || child.stdin.writableNeedDrain ? 'busy' : 'invalid_request';
        let audio;
        if (typeof fish === 'function' && fishPending < 2 && !child.stdin.writableNeedDrain &&
            typeof text === 'string' && text.trim() && [...text].length <= 1500 && !/\[QUIET\]/i.test(text) &&
            Number.isFinite(rate) && rate >= .5 && rate <= 2) {
          fishPending++;
          const ttsStart = Date.now();
          try {
            const safe = speechText(text);
            const wav = safe && await fish(safe, rate, 'pcm', undefined, voice);
            if (current !== call || latestFish !== id) return;
            fishReason = safe ? 'invalid_audio' : 'invalid_request';
            if (Buffer.isBuffer(wav) && wav.length > 44 && wav.length <= 11 * 1024 * 1024 &&
                wav.toString('latin1',0,4) === 'RIFF' && wav.toString('latin1',8,12) === 'WAVE') {
              audio = wav.toString('base64');
              log(JSON.stringify({event:'voice.tts', provider:'fish', tts_ms:Date.now() - ttsStart, chars:safe.length}));
            }
          } catch (err) {
            if (latestFish !== id) return;
            const code = err?.code;
            fishReason = typeof code === 'string' && /^(?:timeout|network|invalid_audio|http_[45]\d{2})$/.test(code) ? code : 'provider';
          }
          finally { fishPending--; }
        }
        if (current === call && latestFish === id && valid()) send({type:'fish', id, audio});
      }
      function takeHeld() {
        const value = held;
        clearTimeout(held?.timer);
        held = null;
        return value;
      }
      // A missing or failed middle part makes the utterance incomplete: never act on the rest.
      function hold(id, text, gap = false) {
        const before = takeHeld();
        if (before) {
          send({type:'transcript',id:before.id,text:''});
          text = [before.text, text].filter(Boolean).join(' ').slice(0, 8000);
          gap = gap || before.gap;
        }
        // Each part arrives within ~20 s of the last. Silence past that is a lost continuation, not a finished phrase.
        held = {id, text, gap, timer:setTimeout(() => queue = queue.then(() => flushHeld(true)).catch(stop), 20000)};
        held.timer.unref?.();
      }
      function repeatRequest(...ids) {
        for (const id of ids) send({type:'transcript',id,text:''});
        // One short, content-free request; nothing from the fragments is sent anywhere.
        call.challenge(t('Did not catch the whole phrase. Please repeat.'));
      }
      function flushHeld(timedOut = false) {
        const value = takeHeld();
        if (!value || current !== call || !valid()) return;
        if (value.gap || timedOut) return repeatRequest(value.id);
        if (recent.size>=8) recent.delete(recent.keys().next().value);
        recent.set(value.text,{until:Date.now()+10000,tail:''});
        send({type:'transcript',id:value.id,text:value.text});
      }
      child.stdout.on('error', stop);
      lines.on('error', stop);
      child.once('error', stop);
      child.once('close', stop);
      child.stdin.on('error', stop);
      lines.on('line', line => {
        if (current !== call || !valid() || line.length > 700000) return stop();
        let msg;
        try { msg = JSON.parse(line); } catch { return stop(); }
        if (msg?.type === 'answer' && typeof msg.sdp === 'string') {
          clearTimeout(timeout);
          resolve({type:'answer',sdp:msg.sdp,rtcId:call.rtcId});
          return;
        }
        if (msg?.type === 'fish_fallback') return fallback(msg);
        if (msg?.type === 'fish') { fishRequest(msg).catch(stop); return; }
        if (msg?.type === 'radio') { radio = msg.enabled === true; return; }
        if (msg?.type === 'release') { queue = queue.then(() => flushHeld()).catch(stop); return; }
        if (msg?.type !== 'speech' || typeof msg.audio !== 'string') return stop();
        // A backlog drops this phrase only; the call and the microphone stay up.
        if (pending >= 4) { send({type:'transcript',id:msg.id,text:''}); return; }
        pending++;
        queue = queue.then(async () => {
          if (current !== call || !valid()) return;
          // Tail of an utterance whose head was already rejected (timeout, lost part) or dropped: never a request alone.
          if (msg.cont === true && !held) { send({type:'transcript',id:msg.id,text:''}); return; }
          const chunks = [Buffer.from(msg.audio, 'base64')];
          chunks.headers = {'content-type':'audio/wav'};
          let text, lost = false, stt;
          const receivedAt = Date.now();
          try {
            const res = await transcribe(chunks);
            text = res.text; sttFailures = 0;
            if (res.provider) stt = { receivedAt, sttEndAt:Date.now(), provider:res.provider, model:res.model };
          }
          catch (err) {
            // Inside a split utterance a failed part is a gap, not a reason to drop the call.
            if (msg.more === true || held) { text = ''; lost = true; }
            else if (msg.interrupted) text = ''; // A failed classification must not discard paused audio.
            else if (++sttFailures >= 3) throw Object.assign(err instanceof Error ? err : new Error('stt'), { endsCall: true });
            else text = ''; // One failed recognition never ends a live call.
          }
          if (current !== call || !valid()) return;
          if (msg.interrupted && isBackchannel(text)) {
            send({type:'transcript',id:msg.id,text:''});
            return;
          }
          // The hard length limit split one continuous utterance: answer once, with the whole text.
          if (msg.more === true) {
            hold(msg.id, text?.trim() || '', lost || !text?.trim());
            return;
          }
          if (held) {
            const before = takeHeld();
            send({type:'transcript',id:before.id,text:''});
            if (before.gap || lost) return repeatRequest(msg.id);
            text = [before.text, text?.trim()].filter(Boolean).join(' ');
          }
          const decision = text && await handleVoice?.(scope,text);
          if (current !== call || !valid()) return;
          if (decision) {
            send({type:'transcript',id:msg.id,text:''});
            call.challenge(decision);
          } else {
            if (text) {
              if (recent.size>=8) recent.delete(recent.keys().next().value);
              const tail = msg.interrupted && typeof msg.tail === 'string' ? msg.tail.slice(0,1000) : '';
              recent.set(text.trim(),{until:Date.now()+10000,tail,stt});
            }
            send({type:'transcript',id:msg.id,text});
          }
        }).catch(err => {
          // Content-free: the error name only. Repeated recognition failure ends the call; any other failure
          // of one utterance (approval check, claim bookkeeping, a write) is dropped for that utterance only.
          log(JSON.stringify({event:'voice.rtc.turn_error', code:String(err?.code || err?.name || 'error').slice(0,40), ends_call:err?.endsCall === true}));
          if (err?.endsCall === true) { send({type:'error'}); stop(); return; }
          send({type:'transcript',id:msg.id,text:''});
        }).finally(() => { pending--; });
      });
      send(request);
    });
  }
  return { offer, close, notify,
    claim:(owner,text)=>current?.owner===owner ? current.claim(text) : undefined,
    challenge:(scope,text)=>current?.scope===scope && current.challenge(text),
  };
}
