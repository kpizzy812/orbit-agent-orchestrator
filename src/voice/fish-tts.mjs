import { hasMp3Header, shortcutMp3 } from './shortcut-mp3.mjs';
import { speechText } from '../miniapp/web/speech.js';
export { speechText };

// Only Node has the provider credential. Fixed endpoint; never log requests, keys or provider errors.
export const validFishVoiceId = id => typeof id === 'string' && /^[a-f0-9]{32}$/i.test(id);
const maxBytes = 120 * 44100 * 2;

// Fish raw signed 16-bit mono PCM. Construct a finite RIFF header rather than
// relying on a streaming WAV with unknown chunk sizes in WebRTC.
function wav(pcm) {
  if (pcm.length < 882 || pcm.length % 2 || pcm.length > maxBytes) throw Error('Invalid PCM');
  const h = Buffer.alloc(44);
  h.write('RIFF'); h.writeUInt32LE(pcm.length+36,4); h.write('WAVEfmt ',8);
  h.writeUInt32LE(16,16); h.writeUInt16LE(1,20); h.writeUInt16LE(1,22);
  h.writeUInt32LE(44100,24); h.writeUInt32LE(88200,28); h.writeUInt16LE(2,32); h.writeUInt16LE(16,34);
  h.write('data',36); h.writeUInt32LE(pcm.length,40);
  return Buffer.concat([h,pcm]);
}

function sampling(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 && n <= 1 ? n : fallback;
}

// Leave 500 ms for IPC and resampling in the 15 s RTC worker.
export const RTC_FISH_TIMEOUT = 14500;
export const SHORTCUT_FISH_TIMEOUT = 15000;
export function createFishTts({key,model,voiceId,streetVoiceId,temperature,topP,fetcher=fetch,timeout:defaultTimeout=RTC_FISH_TIMEOUT,allowFallback=true,defaultVoice=false}={}) {
  const streetVoice = typeof streetVoiceId === 'string' ? streetVoiceId.trim() : '';
  // A key alone in the environment must not opt a self-hosted instance into remote speech. A key the owner saved
  // in /settings is an explicit choice: without a voice ID the provider's default voice speaks (defaultVoice).
  const referenceId = typeof voiceId === 'string' ? voiceId.trim() : '';
  if (!key?.trim() || !(validFishVoiceId(referenceId) || (defaultVoice && !referenceId))) return null;
  const primary = model?.trim() || 's3-pro';
  const models = allowFallback && primary === 's3-pro' ? [primary,'s3-pro-free'] : [primary];
  const tuning = {temperature:sampling(temperature,.4),top_p:sampling(topP,.7)};
  return async (text,rate=1,format='pcm',timeout=defaultTimeout,preset='fish')=>{
    if (preset === 'fish-street' && !validFishVoiceId(streetVoice)) throw Error('Street voice not configured');
    const mp3=format==='mp3';
    const safe=speechText(text);
    if (!safe || safe.length>3000 || !Number.isFinite(rate) || rate<.5 || rate>2) throw Error('Invalid speech');
    let reason = 'network';
    const request=async(model,signal)=>{
      const response=await fetcher('https://api.fish.audio/v1/tts',{
        method:'POST',redirect:'error',signal,
        headers:{Authorization:`Bearer ${key.trim()}`,'Content-Type':'application/json',model},
        body:JSON.stringify({text:safe,reference_id:(preset === 'fish-street' ? streetVoice : referenceId) || undefined,
          ...(mp3 ? {format:'mp3',mp3_bitrate:128} : {format:'pcm',sample_rate:44100}),
          latency:'low',normalize:true,...tuning,prosody:{speed:rate,volume:0}}),
      });
      if (!response.ok) {
        reason = `http_${response.status}`;
        await response.body?.cancel();
        throw Error();
      }
      reason = 'invalid_audio';
      if (!response.body || !/^(?:audio\/|application\/octet-stream)/i.test(response.headers.get('content-type') || '')) throw Error();
      const chunks=[];
      let size=0;
      for await (const chunk of response.body) {
        if ((size+=chunk.length)>maxBytes) throw Error();
        chunks.push(chunk);
      }
      const audio=Buffer.concat(chunks,size);
      if (!mp3) return wav(audio);
      if (!hasMp3Header(audio)) throw Error('Invalid MP3');
      return audio;
    };
    // A retry shares the same absolute deadline; never stack two full waits.
    const deadline = performance.now() + timeout;
    for (const [i,name] of models.entries()) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) break;
      const budget = i+1 < models.length ? Math.min(remaining,timeout-Math.min(500,timeout*.2)) : remaining;
      reason = 'network';
      const controller = new AbortController();
      let timer;
      try {
        return await Promise.race([request(name,controller.signal),new Promise((_,reject)=>{timer=setTimeout(()=>{ reason='timeout'; reject(); },budget);})]);
      } catch { controller.abort(); }
      finally { clearTimeout(timer); }
    }
    throw Object.assign(Error('Fish Audio unavailable'), { code:reason });
  };
}

// `info.provider` reports the audio source: fish, piper (local fallback) for the caller's log.
export function shortcutSpeech(piper,fish,{fishTimeout=SHORTCUT_FISH_TIMEOUT}={}) {
  if (!piper) return null;
  return {async speak(text,voice=fish?'fish':'dmitri',info={}) {
    const safe=speechText(text);
    if (!safe) throw Error('Invalid speech');
    if (voice==='fish' && fish) {
      try { const audio=await fish(safe,1,'mp3',fishTimeout); info.provider='fish'; return audio; } catch { /* Local fallback only. */ }
    }
    const audio=await shortcutMp3(await piper.speak(safe,voice==='irina'?'irina':'dmitri'));
    info.provider='piper';
    return audio;
  }};
}
