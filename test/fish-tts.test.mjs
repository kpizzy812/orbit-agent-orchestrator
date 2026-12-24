import test from 'node:test';
import assert from 'node:assert/strict';
import { createFishTts, shortcutSpeech, speechText } from '../src/voice/fish-tts.mjs';
import { speechText as clientSpeech } from '../src/miniapp/web/speech.js';

import { silenceMp3 } from '../src/voice/shortcut-mp3.mjs';

const piper={speak:(text,voice)=>Buffer.from(`${voice}:${text}`)};
const pcm=()=>new Response(Buffer.alloc(4410,1),{headers:{'content-type':'audio/pcm'}});

const config={key:'fixture',voiceId:'a'.repeat(32)};

test('Fish stays disabled without both a key and a valid explicit voice; shortcuts stay local',async()=>{
  const fetcher=()=>assert.fail('unexpected Fish request');
  for (const options of [{key:'fixture'},{...config,key:' '},{...config,voiceId:'  '},
    {...config,voiceId:'invalid'},{...config,voiceId:'g'.repeat(32)}]) {
    const fish=createFishTts({...options,fetcher});
    assert.equal(fish,null);
    const tts=shortcutSpeech(piper,fish);
    assert.equal((await tts.speak('test','fish')).toString(),'dmitri:test');
  }
});

test('paid S3 defaults to calm delivery and retries 402 with identical free voice',async()=>{
  const calls=[];
  const fish=createFishTts({...config,fetcher:async(_,opts)=>{
    calls.push([opts.headers.model,JSON.parse(opts.body)]);
    return calls.length===1 ? new Response('',{status:402}) : pcm();
  }});
  await fish('Check',1.15);
  assert.deepEqual(calls.map(c=>c[0]),['s3-pro','s3-pro-free']);
  assert.deepEqual(calls[0][1],calls[1][1]);
  assert.equal(calls[0][1].temperature,.4);
  assert.equal(calls[0][1].top_p,.7);
  assert.equal(calls[0][1].reference_id,config.voiceId);
});

test('Orbit presets are per request and never accept raw reference IDs',async()=>{
  for (const streetVoiceId of [undefined, 'bad', 'g'.repeat(32)]) {
    const invalid=createFishTts({...config,streetVoiceId,fetcher:()=>assert.fail('unexpected request')});
    await assert.rejects(invalid('Test',1,'pcm',undefined,'fish-street'),/not configured/);
  }
  const ids=[];
  const fish=createFishTts({...config,streetVoiceId:'b'.repeat(32),fetcher:async(_,opts)=>{
    ids.push(JSON.parse(opts.body).reference_id);
    return pcm();
  }});
  for (const preset of ['fish-street','fish','arbitrary']) await fish('Test',1,'pcm',undefined,preset);
  assert.deepEqual(ids,['b'.repeat(32),config.voiceId,config.voiceId]);
});

test('sampling overrides and timeout fallback, with no paid retry for an explicit free model',async()=>{
  const calls=[];
  const fetcher=async(_,opts)=>{
    calls.push(opts);
    if(calls.length===1) return new Promise(()=>{});
    return pcm();
  };
  await createFishTts({...config,temperature:'0.38',topP:'0.75',timeout:2000,fetcher})('Test'); // the retry gets a fifth of the time: 40 ms of 200 were too few on a busy server
  assert.equal(calls[0].signal.aborted,true);
  assert.equal(calls[1].headers.model,'s3-pro-free');
  assert.equal(JSON.parse(calls[1].body).temperature,.38);
  assert.equal(JSON.parse(calls[1].body).top_p,.75);
  for(const options of [{model:'s3-pro-free'},{model:'s3-pro',allowFallback:false}]) {
    const models=[];
    await assert.rejects(createFishTts({...config,...options,fetcher:async(_,o)=>{
      models.push(o.headers.model);return new Response('',{status:402});
    }})('Test'));
    assert.deepEqual(models,[options.model]);
  }
});

test('Fish receives selected model, voice and speed, returns finite mono PCM16 WAV',async()=>{
  const fish=createFishTts({...config,model:'s2.1-pro',voiceId:`  ${'b'.repeat(32)} `,fetcher:async(url,options)=>{
    assert.equal(url,'https://api.fish.audio/v1/tts');
    assert.equal(options.headers.model,'s2.1-pro');
    assert.equal(options.redirect,'error');
    const req=JSON.parse(options.body);
    assert.equal(req.reference_id,'b'.repeat(32));
    assert.equal(req.prosody.speed,1.25);
    assert.equal(req.sample_rate,44100);
    assert.equal(req.format,'pcm');
    assert.ok(!req.text.includes('hidden-data'));
    return pcm();
  }});
  const wav=await fish('Hello Bearer hidden-data',1.25);
  assert.equal(wav.toString('ascii',0,4),'RIFF');
  assert.equal(wav.readUInt32LE(24),44100);
  assert.equal(wav.readUInt32LE(40),4410);
  assert.equal(wav.readUInt16LE(22),1);
  assert.equal(wav.readUInt16LE(34),16);
});

test('Shortcut defaults to Fish when configured, explicit Piper remains local',async()=>{
  const calls=[];
  const fish=createFishTts({...config,fetcher:async(_,opts)=>{
    calls.push([opts.headers.model,JSON.parse(opts.body)]);
    if (calls.length===1) return new Response('',{status:402});
    if (calls.length===3) return pcm();
    return new Response(silenceMp3(),{headers:{'content-type':'audio/mpeg'}});
  }});
  const tts=shortcutSpeech(piper,fish);
  assert.deepEqual(await tts.speak('test Bearer hidden-data'),silenceMp3());
  assert.equal((await tts.speak('local','irina')).toString(),'irina:local');
  assert.deepEqual(calls.map(c=>c[0]),['s3-pro','s3-pro-free']);
  assert.deepEqual(calls[0][1],calls[1][1]);
  assert.equal(calls[0][1].format,'mp3');
  assert.equal(calls[0][1].mp3_bitrate,128);
  assert.ok(!calls[0][1].text.includes('hidden-data'));
  assert.equal((await fish('WebRTC')).toString('ascii',0,4),'RIFF');
  assert.equal(calls[2][1].format,'pcm');
  assert.ok(!('mp3_bitrate' in calls[2][1]));
  assert.equal((await shortcutSpeech(piper,createFishTts({})).speak('test')).toString(),'dmitri:test');
  assert.ok(!speechText('FISH_API_KEY=hidden-data').includes('hidden-data'));
});

test('HTTP errors, quota, network failure, malformed audio and timeout fall back to Dmitri',async()=>{
  for(const fetcher of [async()=>new Response('',{status:429}),async()=>new Response('',{status:402}),
      async()=>{throw Error('network');},async()=>new Response('bad'),async()=>new Promise(()=>{})]) {
    const tts=shortcutSpeech(piper,createFishTts({...config,fetcher}),{fishTimeout:30});
    assert.equal((await tts.speak('check','fish')).toString(),'dmitri:check');
  }
});

test('Siri shortcut gives Fish 15 s and reports the source, with 14 s for the primary call voice',async()=>{
  const seen=[];
  const hung=()=>new Promise(()=>{});
  const mkFish=timeouts=>async(text,rate,format,timeout)=>{ timeouts.push(timeout); return Buffer.from('ID3\x04\x00\x00\x00\x00\x00\x00\xff\xfb\x90\x00'); };
  const info={};
  const tts=shortcutSpeech(piper,mkFish(seen));
  await tts.speak('Hello','fish',info);
  assert.deepEqual([seen[0],info.provider],[15000,'fish']);
  // Fish failure falls back to the local voice and says so.
  const failing=shortcutSpeech(piper,async()=>{throw Error();});
  const second={};
  await failing.speak('Hello','fish',second);
  assert.equal(second.provider,'piper');
  const local={};
  await failing.speak('Hello','dmitri',local);
  assert.equal(local.provider,'piper');
  // Without an explicit timeout, createFishTts allows 14 s for the primary voice for WebRTC.
  const deadlines=[];
  const realSetTimeout=globalThis.setTimeout;
  globalThis.setTimeout=(fn,ms,...a)=>{ deadlines.push(ms); return realSetTimeout(fn,ms,...a); };
  try {
    const fish=createFishTts({...config,fetcher:async()=>pcm()});
    await fish('Call');
    await createFishTts({...config,allowFallback:false,fetcher:async()=>pcm()})('Shortcut',1,'pcm',15000);
  } finally { globalThis.setTimeout=realSetTimeout; }
  assert.ok(deadlines.some(ms=>ms>13500 && ms<=14000),'calls get ~14 s');
  assert.ok(deadlines.some(ms=>ms>14000 && ms<=15000),'shortcut gets ~15 s');
  void hung;
});


test('the browser and all Node consumers share an idempotent speech filter',()=>{
  assert.equal(speechText,clientSpeech);
  for(const [input,expected] of [
    [null,''], ['**[quiet]**',''], ['[QUIET] Must not be spoken.',''],
    ['> **🎤 Question?**\r\n\r\n_🎙️ Clarification!_\r## **Answer**','Answer'],
    ['### Heading\n- [x] _Checked_.\n2. ~~Old~~ and `my_file`.','Heading\nChecked.\nOld and my_file.'],
    ['C# and #42, 2 * 3 = 6, 2*3, 5 > 3, -2°C.','C# and #42, 2 times 3 = 6, 2 times 3, 5 > 3, -2°C.'],
    ['***Important***: one * two, more * and \\*three\\*.','Important: one two, more and three.'],
    ['---\n===\n — Checked.\n- Queued.\n• Not shipped.\n---\n', 'Checked.\nQueued.\nNot shipped.'],
    ['### Summary\n| Project | Status |\n|:-----|:---:|\n| `bot` | **ready** ✅ |\n| app | *waiting* 🛠️ |', 'Summary\nProject, Status\nbot, ready\napp, waiting'],
    ['🤖 Answer.\n🎤 Someone else\'s line.\n- 🎙️ Hide this too.\n🔧 **Continuing** 👩🏽‍💻!', 'Answer.\nContinuing!'],
    ['Look at www.example.com/a?token=inside. [Here](https://site.test).', 'Look at [link]. Here.'],
    ['---\n===\n|---|---|\n*\n**\n###\n✅\n—\n•', ''],
    ['All.\n```js\nprivate()\n```\nMore.\n~~~py\nmore()', 'All.\nMore.'],
    ['<b>Status</b><br><i>Queued.</i><pre>hidden</pre>','Status\nQueued.'],
    ['[Document](https://site.test/a_(b)) and <a href="https://site.test">report</a>.','Document and report.'],
    ['Look at [report](https://site.test/unclosed','Look at report'],
    ['Site https://example.invalid/path?token=private. Next.', 'Site [link]. Next.'],
    ['**Password:** "closed for speech". FISH_API_KEY=private. Bearer abc.xyz', '[hidden]. [hidden]. [hidden]'],
    ['sk-abc ghp_a1 github_pat_abc gsk_foo '+ 'a'.repeat(32), '[hidden] [hidden] [hidden] [hidden] [hidden]'],
    ['MEMORY {"task":1}\nLesson: internal\nAnswer.\n**Reflection:** more','Answer.'],
  ]) {
    assert.equal(speechText(input),expected, input);
    assert.equal(speechText(expected),expected, input);
  }
  assert.equal(speechText('🎤 Question?\nword𐐀', {limit:5}), 'word');
});

test('Fish payload and Piper fallback receive identical text, never an empty utterance',async()=>{
  const seen=[];
  const fish=createFishTts({...config,allowFallback:false,fetcher:async(_,opts)=>{
    seen.push(JSON.parse(opts.body).text);
    return new Response('',{status:429});
  }});
  const tts=shortcutSpeech({speak(text){seen.push(text);return Buffer.from('local');}},fish);
  await tts.speak('🎤 Question?\n**Summary**: [report](https://example.invalid) `v2`.');
  await assert.rejects(tts.speak('🎤 Question?'),/Invalid speech/);
  await assert.rejects(fish('[QUIET]'),/Invalid speech/);
  assert.deepEqual(seen,['Summary: report v2.','Summary: report v2.']);
});

test('speech removes leading voice summaries and emphasis but keeps the actual answer',()=>{
  assert.equal(speechText('  🎤 **Request?**\r\n 🎤 Another question.\n\n**Done.** *Checked*.'),'Done. Checked.');
  assert.equal(speechText('🎤 No answer'),'');
  assert.equal(speechText('Sound 🎤 on. 2 * 3 = 6.'),'Sound on. 2 times 3 = 6.');
});
