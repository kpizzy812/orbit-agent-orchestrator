// --live PATH uploads a reference WAV to Fish. Only use recordings with consent.
// To retry without another upload, set FISH_VOICE_ID and run with --resume.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { createFishTts, validFishVoiceId } from '../src/voice/fish-tts.mjs';
import { data } from '../src/i18n.mjs';

export async function preview({wav, env, fetcher=fetch, report=console.log}) {
  const key = env.FISH_API_KEY?.trim() || env.FISH_AUDIO_API_KEY?.trim();
  if (!key) throw Error('Missing Fish key');
  let id = wav ? undefined : env.FISH_VOICE_ID?.trim();
  const signal = AbortSignal.timeout(120000);
  async function model(body) {
    const response = await fetcher('https://api.fish.audio/model' + (body ? '' : `/${id}`), {
      method:body ? 'POST' : 'GET', body, signal, redirect:'error',
      headers:{Authorization:`Bearer ${key}`},
    });
    if (!response.ok) throw Error(`Fish model HTTP ${response.status}`);
    const data = await response.json();
    if (data.visibility !== 'private' || !validFishVoiceId(data._id) || (!body && data._id !== id))
      throw Error('Unexpected Fish model');
    return data;
  }
  let form;
  if (wav) {
    if (wav.toString('ascii',0,4)!=='RIFF' || wav.toString('ascii',8,12)!=='WAVE') throw Error('Expected WAV');
    form = new FormData();
    form.set('visibility','private');
    form.set('title','Orbit Custom Voice');
    form.set('type','tts');
    form.set('train_mode','fast');
    form.set('voices',new Blob([wav],{type:'audio/wav'}),'reference.wav');
  } else if (!validFishVoiceId(id)) throw Error('Invalid FISH_VOICE_ID');
  let voice = await model(form);
  id = voice._id;
  if (wav) report('Private voice created. Set FISH_VOICE_ID from your Fish dashboard to use or resume it.');
  while (voice.state !== 'trained') {
    if (!['created','training'].includes(voice.state)) throw Error('Fish training failed');
    await delay(2000,undefined,{signal});
    voice = await model();
  }
  let status;
  const synth = createFishTts({key,model:env.FISH_MODEL,voiceId:id,allowFallback:false,
    temperature:env.FISH_TEMPERATURE,topP:env.FISH_TOP_P,
    fetcher:async (...args)=>{
      const response = await fetcher(...args);
      status = response.status;
      return response;
    }});
  const start = performance.now();
  try {
    const audio = await synth(data('fishPreview.text', 'Hello, this is Orbit, I am checking how the new voice sounds.'),1,'mp3');
    report({status,ms:Math.round(performance.now()-start),bytes:audio.length});
    return audio;
  } catch {
    report({status,ms:Math.round(performance.now()-start)});
    throw Error('Fish preview failed');
  }
}

if (import.meta.main) {
  const [mode,arg,...extra] = process.argv.slice(2);
  if (extra.length || !(mode==='--live' && arg || mode==='--resume' && arg===undefined))
    throw Error('Requires --live reference.wav or --resume with FISH_VOICE_ID; charges may apply');
  const wav = mode==='--live' ? await readFile(arg) : undefined;
  const audio = await preview({wav,env:process.env}).catch(error=>{
    // Never print provider response bodies or network details.
    if (/^Fish model HTTP \d{3}$/.test(error.message)) console.error(error.message);
    throw Error('Check key, WAV, model status and connection; use --resume with FISH_VOICE_ID if created');
  });
  await mkdir('tmp',{recursive:true,mode:0o700});
  await writeFile('tmp/custom-voice-test.mp3',audio,{flag:'wx',mode:0o600});
}
