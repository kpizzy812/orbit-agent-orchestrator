import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createFishTts, shortcutSpeech } from '../src/voice/fish-tts.mjs';
import { shortcutMp3, silenceMp3 } from '../src/voice/shortcut-mp3.mjs';

const env={PATH:process.env.PATH};
const skip=['ffprobe','ffmpeg'].some(tool=>spawnSync(tool,['-version'],{env}).status!==0);
function probe(input,rate='128000') {
  const result=execFileSync('ffprobe',['-v','error','-show_entries','stream=codec_name,bit_rate',
    '-of','json','pipe:0'],{input,env});
  assert.deepEqual(JSON.parse(result).streams,[{codec_name:'mp3',bit_rate:rate}]);
}

const wav=()=>createFishTts({key:'fixture',voiceId:'b'.repeat(32),fetcher:async()=>new Response(Buffer.alloc(8820),
  {headers:{'content-type':'audio/pcm'}})})('fixture');

test('silenceMp3 is synchronous, small and independent of previous callers',()=>{
  const first=silenceMp3();
  assert.ok(Buffer.isBuffer(first) && first.length<1024);
  first.fill(0);
  assert.notDeepEqual(first,silenceMp3());
});

test('dedup MP3 probes and decodes to silence',{skip},()=>{
  const input=silenceMp3();
  probe(input,'64000'); // generated silence keeps its tiny 64 kbps frame
  const pcm=execFileSync('ffmpeg',['-v','error','-i','pipe:0','-f','s16le','pipe:1'],{input,env});
  assert.ok(pcm.length>0 && pcm.every(byte=>byte===0));
});

test('invalid paid and free audio falls back to local Piper WAV encoded as MP3',{skip},async()=>{
  const calls=[];
  const fish=createFishTts({key:'fixture',voiceId:'b'.repeat(32),fetcher:async(_,opts)=>{
    calls.push(opts.headers.model);
    return new Response('invalid',{headers:{'content-type':'audio/mpeg'}});
  }});
  const piper={speak:async(text,voice)=>{calls.push(voice);return wav();}};
  const tts=shortcutSpeech(piper,fish);
  probe(await tts.speak('test'));
  probe(await tts.speak('test','irina'));
  assert.deepEqual(calls,['s3-pro','s3-pro-free','dmitri','irina']);
});

test('missing ffmpeg preserves the original WAV',async()=>{
  const input=await wav();
  const path=process.env.PATH;
  try {
    process.env.PATH='/nonexistent';
    assert.equal(await shortcutMp3(input),input);
  } finally { process.env.PATH=path; }
});
