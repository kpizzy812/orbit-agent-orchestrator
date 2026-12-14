import test from 'node:test';
import assert from 'node:assert/strict';
import { preview } from '../scripts/custom-fish-voice.mjs';
import { sampleConfig } from '../scripts/fish-samples.mjs';

const env = {FISH_API_KEY:'fixture',FISH_VOICE_ID:'old'};
const id = 'a'.repeat(32);

test('private upload previews only the new voice',async()=>{
  const reports = [];
  const wav = Buffer.from('RIFF0000WAVE');
  const fetcher = async (url,{body})=>{
    if (url==='https://api.fish.audio/model') {
      assert.equal(body.get('visibility'),'private');
      assert.equal(body.get('train_mode'),'fast');
      assert.equal(body.get('type'),'tts');
      assert.equal(body.get('title'),'Orbit Custom Voice');
      assert.equal(body.get('voices').size,wav.length);
      return Response.json({_id:id,visibility:'private',state:'trained'});
    }
    assert.equal(url,'https://api.fish.audio/v1/tts');
    assert.equal(JSON.parse(body).reference_id,id);
    return new Response(Buffer.from([255,251,144,0]),{headers:{'content-type':'audio/mpeg'}});
  };
  await preview({wav,env,fetcher,report:value=>reports.push(value)});
  assert.ok(!JSON.stringify(reports).includes(id));
  assert.equal(reports[1].status,200);
  assert.equal(reports[1].bytes,4);
  assert.ok(reports[1].ms>=0);
});

test('resume rejects non-private models before synthesis',async()=>{
  const fetcher = async (url,{method})=>{
    assert.equal(method,'GET');
    assert.equal(url,`https://api.fish.audio/model/${id}`);
    return Response.json({_id:id,visibility:'public',state:'trained'});
  };
  await assert.rejects(preview({env:{...env,FISH_VOICE_ID:id},fetcher}),/Unexpected Fish model/);
});

test('resume and samples validate environment IDs before any request, including optional comparisons',async()=>{
  const fetcher=()=>assert.fail('unexpected Fish request');
  for (const voiceId of [undefined,' ', 'bad']) {
    const invalid={...env,FISH_VOICE_ID:voiceId};
    await assert.rejects(preview({env:invalid,fetcher}),/FISH_VOICE_ID/);
    assert.throws(()=>sampleConfig(invalid),/FISH_VOICE_ID/);
  }
  const config={FISH_AUDIO_API_KEY:'fixture',FISH_VOICE_ID:` ${id} `};
  assert.deepEqual(sampleConfig(config),{key:'fixture',ids:[id]});
  const other='b'.repeat(32);
  assert.deepEqual(sampleConfig({...config,FISH_SAMPLE_VOICE_IDS:`${other}, ${id}`}).ids,[id,other]);
  assert.throws(()=>sampleConfig({...config,FISH_SAMPLE_VOICE_IDS:`${other},bad`}),/FISH_SAMPLE_VOICE_IDS/);
  assert.throws(()=>sampleConfig({FISH_VOICE_ID:id}),/Fish key/);
});
