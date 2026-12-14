// Explicit opt-in benchmark only. No provider credentials or voice IDs in logs or filenames.
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createFishTts, validFishVoiceId } from '../src/voice/fish-tts.mjs';
import { data } from '../src/i18n.mjs';

export function sampleConfig(env) {
  const key = env.FISH_API_KEY?.trim() || env.FISH_AUDIO_API_KEY?.trim();
  const extra = env.FISH_SAMPLE_VOICE_IDS?.trim();
  const ids = [env.FISH_VOICE_ID?.trim(), ...(extra ? extra.split(',').map(id=>id.trim()) : [])];
  // Validate the entire comparison before making any billable request.
  if (!key || ids.length > 3 || !ids.every(validFishVoiceId)) {
    throw Error('Requires Fish key, FISH_VOICE_ID and up to two optional comma-separated FISH_SAMPLE_VOICE_IDS');
  }
  return {key, ids:[...new Set(ids)]};
}

if (import.meta.main) {
  if (process.argv[2] !== '--live') throw Error('Requires --live; provider charges may apply');
  const {key, ids} = sampleConfig(process.env);
  const dir = fileURLToPath(new URL('../data/tmp/fish-samples/',import.meta.url));
  await mkdir(dir,{recursive:true,mode:0o700});
  const text=data('fishSamples.text', 'Connection check. Can you hear me now?');
  let best, latency=Infinity;
  for (const [index,voiceId] of ids.entries()) {
    const label=`voice-${index+1}`;
    for (const model of index ? [best] : ['s3-pro','s2.1-pro']) {
      const synth=createFishTts({key,model,voiceId,allowFallback:false});
      const start=performance.now();
      try {
        const audio=await synth(text);
        const ms=Math.round(performance.now()-start);
        const file=`${label}-${model}.mp3`;
        const mp3=execFileSync('ffmpeg',['-v','error','-f','wav','-i','pipe:0','-f','mp3','pipe:1'],{
          input:audio,env:{PATH:'/usr/bin:/bin'},maxBuffer:4000000,timeout:10000});
        await writeFile(join(dir,file),mp3,{flag:'wx',mode:0o600});
        console.log(file,ms,'ms');
        if(!index && ms<latency){best=model;latency=ms;}
      } catch { console.warn(label,model,'sample unavailable'); }
    }
    if(!best){process.exitCode=1;break;}
  }
}
