import test from 'node:test';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createRtc, audioOffer, isBackchannel } from '../src/voice/voice-rtc.mjs';
import { createTmaServer } from '../src/miniapp/tma-server.mjs';

const offer = {type:'offer',sdp:'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=candidate:client\r\na=end-of-candidates\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n'};
test('audio signalling rejects extra media, drops untrusted candidates and is disabled by default', () => {
  assert.equal(createRtc({}),null);
  assert.doesNotMatch(audioOffer(offer).sdp,/candidate/);
  assert.throws(()=>audioOffer({...offer,sdp:offer.sdp+'m=video 123\r\n'}),{status:400});
  assert.throws(()=>audioOffer({...offer,type:'answer'}),{status:400});
});

test('negotiated call voice uses Fish only when available, preserving explicit local choices', () => {
  for (const voice of [undefined, 'unknown', 'fish']) {
    assert.equal(audioOffer({...offer, voice}, true).voice, 'fish');
    assert.equal(audioOffer({...offer, voice}, false).voice, 'dmitri');
  }
  for (const voice of ['irina','dmitri']) assert.equal(audioOffer({...offer, voice}, true).voice, voice);
});

function rtcHarness(t, options = {}) {
  const children = [];
  const rtc = createRtc({python:process.execPath, espeak:process.execPath, transcribe:async()=>({}), ...options,
    launch() {
      const child = Object.assign(new EventEmitter(), {stdin:new PassThrough(), stdout:new PassThrough(),
        reply(msg) { this.stdout.write(JSON.stringify(msg)+'\n'); }});
      children.push(child);
      return child;
    }});
  t.after(() => rtc.close());
  return {rtc, children};
}

test('same owner reconnect waits for port release; stale close and EPIPE cannot stop successor', async t => {
  const {rtc,children} = rtcHarness(t);
  const start = (owner = 'tma') => rtc.offer(owner, offer, () => true);
  const first = start();
  const old = Object.assign(children[0], {pid:123, exitCode:null});
  old.reply({type:'answer', sdp:'first'});
  const {rtcId} = await first;
  await assert.rejects(start('browser'), {status:409});
  await assert.rejects(rtc.offer('tma', {type:'bad'}, () => true), {status:400});
  assert.equal(old.stdin.writable, true);
  const superseded = start();
  const second = start();
  assert.equal(children.length,1);
  assert.equal(old.stdin.writableEnded,true);
  old.emit('exit',0);
  await assert.rejects(superseded, /superseded/);
  const fresh = children[1];
  fresh.reply({type:'answer', sdp:'second'});
  const next = await second;
  assert.ok(next.rtcId && next.rtcId !== rtcId);
  rtc.close('tma',rtcId);
  rtc.close('browser',next.rtcId);
  old.stdin.emit('error',Object.assign(Error(), {code:'EPIPE'}));
  fresh.reply({type:'radio',enabled:true});
  assert.equal(rtc.notify('Check'),true);
  rtc.close('tma',next.rtcId);
  assert.equal(fresh.stdin.writableEnded,true);
});

test('sync and async worker pipe errors safely release the call slot', async t => {
  const {rtc,children} = rtcHarness(t);
  for (const failure of ['throw','callback','event']) {
    const answer = rtc.offer('owner',offer,()=>true);
    const child = children.at(-1);
    child.reply({type:'answer',sdp:'remote'});
    await answer;
    child.reply({type:'radio',enabled:true});
    const err = Object.assign(Error('broken pipe'),{code:'EPIPE'});
    if (failure === 'event') child.stdin.emit('error',err);
    else {
      child.stdin.write = (_,cb) => { if (failure === 'throw') throw err; queueMicrotask(()=>cb(err)); };
      rtc.notify('Radio');
      await Promise.resolve();
    }
    assert.equal(rtc.notify('Later'),false);
    assert.equal(child.stdin.writableEnded,true);
  }
});

test('Fish fallback logs only allowlisted codes after confirmation by the worker', async t => {
  const logs = [];
  let code;
  const {rtc,children} = rtcHarness(t,{log:line=>logs.push(JSON.parse(line)),fish:async()=>{
    throw Object.assign(Error('private provider details'),{code});
  }});
  const answer = rtc.offer('owner',offer,()=>true);
  const child = children[0];
  assert.equal(JSON.parse(child.stdin.read()).voice,'fish');
  child.reply({type:'answer',sdp:'remote'});
  await answer;
  for (const [i,reason] of ['http_429','timeout','private-key','network','network'].entries()) {
    code = reason;
    const id = String(i);
    child.reply({type:'fish',id,text:'private phrase',rate:1});
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(JSON.parse(child.stdin.read()),{type:'fish',id});
    assert.equal(logs.length,i);
    child.reply({type:'fish_fallback',id,reason:i===4 ? 'worker_timeout' : 'provider'});
  }
  assert.deepEqual(logs,['http_429','timeout','provider','network','worker_timeout'].map(code=>({event:'voice.rtc.fish_to_piper',code})));
});

test('notify writes only to the current validated worker after its radio handshake', async t => {
  let child, valid = true;
  const rtc = createRtc({python:process.execPath, espeak:process.execPath, transcribe:async () => ({}),
    launch() {
      child = Object.assign(new EventEmitter(), {stdin:new PassThrough(), stdout:new PassThrough()});
      return child;
    }});
  t.after(() => rtc.close());
  const emit = msg => child.stdout.write(JSON.stringify(msg)+'\n');
  assert.equal(rtc.notify('No call'), false);
  const answer = rtc.offer('owner', offer, () => valid);
  emit({type:'answer', sdp:'remote'});
  await answer;
  child.stdin.read();
  assert.equal(rtc.notify('Before permission'), false);
  emit({type:'radio', enabled:true});
  assert.equal(rtc.notify(' [QUIET] '), false);
  assert.equal(rtc.notify('🎤 Request?'), false);
  assert.equal(rtc.notify('```test\ninternal'), false);
  assert.equal(rtc.notify('🎤 Request?\n**News:** [report](https://example.invalid).'), true);
  assert.deepEqual(JSON.parse(child.stdin.read()), {type:'notify', text:'News: report.'});
  assert.equal(rtc.notify('news:  report.'), false, 'the same news is not read twice in a call');
  emit({type:'radio', enabled:false});
  assert.equal(rtc.notify('Off'), false);
  emit({type:'radio', enabled:true});
  valid = false;
  assert.equal(rtc.notify('Expired'), false);
  rtc.close();
  valid = true;
  const next = rtc.offer('owner', offer, () => valid);
  emit({type:'answer', sdp:'next'});
  await next;
  assert.equal(rtc.notify('Another call'), false);
});

async function fishCall(t, fish) {
  const child = Object.assign(new EventEmitter(), {stdin:new PassThrough(), stdout:new PassThrough()});
  const rtc = createRtc({python:process.execPath, espeak:process.execPath, fish,
    transcribe:async () => ({text:'ok'}), launch(_, __, {env}) {
      assert.ok(!Object.keys(env).some(k => /fish|key|token/i.test(k)));
      return child;
    }});
  t.after(() => rtc.close());
  const emit = msg => child.stdout.write(JSON.stringify(msg)+'\n');
  const answer = rtc.offer('owner', {...offer,voice:'fish'}, () => true);
  emit({type:'answer',sdp:'remote'});
  await answer;
  assert.equal(JSON.parse(child.stdin.read()).voice,fish ? 'fish' : 'dmitri');
  return async (id, fields={}) => {
    emit({type:'fish',id,text:'Hello',rate:1.25,...fields});
    await new Promise(resolve => setImmediate(resolve));
    const data = child.stdin.read();
    return data && JSON.parse(data);
  };
}

test('Fish RPC bounds input and returns only WAV or a fallback signal', async t => {
  const wav = Buffer.from('524946462600000057415645666d7420100000000100010044ac0000885801000200100064617461020000000000','hex');
  const calls = [];
  const request = await fishCall(t, async (...args) => {
    calls.push(args);
    if (calls.length === 1) return wav;
    if (calls.length === 2) throw Error('private details');
    return Buffer.concat([wav,Buffer.alloc(11*1024*1024)]);
  });
  assert.deepEqual(await request('1',{voice:'fish-street',text:'🎤 Request?\n**Hello**'}),{type:'fish',id:'1',audio:wav.toString('base64')});
  assert.deepEqual(calls,[['Hello',1.25,'pcm',undefined,'fish-street']]);
  for (const [i,fields] of [{},{},{rate:3},{text:'x'.repeat(1501)},{text:'[QUIET]'}].entries()) {
    const id = String(i+2);
    assert.deepEqual(await request(id,fields),{type:'fish',id});
  }
  assert.equal(calls.length,3);
  const offline = await fishCall(t);
  assert.deepEqual(await offline('1'),{type:'fish',id:'1'});
});

test('interrupted Fish work is bounded and does not block transcription', async t => {
  const pending = [];
  const request = await fishCall(t, () => new Promise(resolve => pending.push(resolve)));
  assert.equal(await request('1'),null);
  assert.deepEqual(await request('2',{type:'speech',audio:'AA=='}),{type:'transcript',id:'2',text:'ok'});
  assert.equal(await request('3'),null);
  assert.deepEqual(await request('4'),{type:'fish',id:'4'});
  assert.equal(pending.length,2);
  pending.forEach(resolve => resolve(null));
  assert.deepEqual(await request('5',{rate:0}),{type:'fish',id:'5'});
});

// Optional local integration. No Telegram, hosted ASR or real microphone.
test('Chromium exchanges real inbound/outbound audio with Python in an isolated network', {skip:!process.env.RTC_TEST_PLAYWRIGHT,timeout:25000}, async t => {
  const { chromium } = await import(process.env.RTC_TEST_PLAYWRIGHT);
  let received = false;
  const rtc = createRtc({bind:process.env.RTC_TEST_BIND,piperDir:process.env.RTC_PIPER_DIR,python:process.env.RTC_PYTHON,espeak:process.env.RTC_ESPEAK,
    async transcribe(audio) {
      received = audio[0].toString('ascii',0,4)==='RIFF' && audio[0].length > 5000;
      return {text:'test transcript'};
    }});
  assert.ok(rtc);
  const server = createTmaServer({botToken:'test',ownerId:1,webDir:'tma',api:{rtc,voiceGeneration:()=>1}});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{ rtc.close(); server.close(); });
  const p = new URLSearchParams({auth_date:String(Math.floor(Date.now()/1000)),user:'{"id":1}'});
  const key = createHmac('sha256','WebAppData').update('test').digest();
  p.set('hash',createHmac('sha256',key).update([...p.entries()].map(x=>x.join('=')).join('\n')).digest('hex'));
  const browser = await chromium.launch({executablePath:process.env.RTC_TEST_CHROME,args:['--autoplay-policy=no-user-gesture-required']});
  t.after(()=>browser.close());
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}/app.css`);
  const result = await page.evaluate(async auth=>{
    const {rtcClient} = await import('/rtc.js');
    const ctx = new AudioContext();
    await ctx.resume();
    const dest = ctx.createMediaStreamDestination();
    const oscillator = ctx.createOscillator();
    oscillator.connect(dest);
    let pc, stage='init';
    const phases=[];
    const mock = {navigator:{mediaDevices:{getUserMedia:async()=>dest.stream}}, Audio, MediaStream,
      RTCPeerConnection:class extends RTCPeerConnection {constructor(options){super(options);pc=this;}}};
    async function signal(path, body) {
      const res = await fetch(path,{method:'POST',headers:{authorization:auth,'content-type':'application/json'},body:JSON.stringify(body)});
      if(!res.ok) throw Error(`Signalling ${res.status}`);
      return res.json();
    }
    const api = async (path, body) => {
      // Simulate losing the first answer before ICE connects. The second
      // worker has to bind the same UDP port, then survive the late close.
      if (body.type !== 'offer') return signal(path, body);
      const first = await signal(path,body);
      const result = await signal(path,body);
      if (!first.rtcId || !result.rtcId || result.rtcId === first.rtcId) throw Error('Missing RTC identity');
      await signal(`${path}/close`,{rtcId:first.rtcId});
      if (result.sdp) {
        const lines = result.sdp.split('\n').filter(l=>l.startsWith('a=candidate:'));
        if (!lines.length || lines.some(l=>l.split(' ')[5] !== '24781')) throw Error('Unexpected ICE port');
      }
      return result;
    };
    return new Promise((resolve,reject)=>{
      const client = rtcClient(mock,api,{
        ready(){stage='ready';oscillator.start(ctx.currentTime+.25);oscillator.stop(ctx.currentTime+1.1);},
        transcript(text){
          stage='transcript'; client.mute(true);
          client.say('Voice connection check.',1);
          const timer = setInterval(async()=>{
            for(const report of (await pc.getStats()).values()) if(report.type==='inbound-rtp' && report.totalAudioEnergy>0) {
              clearInterval(timer); client.close(); resolve({text,phases});
            }
          },100);
        },
        phase(value){phases.push(value);stage=value;},failed(e){ reject(Error(`RTC failed: ${e?.message || pc?.connectionState}`)); },
      });
      setTimeout(async()=>{
        const stats=[...(await pc.getStats()).values()].filter(s=>['inbound-rtp','outbound-rtp','media-source'].includes(s.type)).map(s=>[s.type,s.totalAudioEnergy,s.packetsReceived,s.packetsSent]);
        reject(Error(`Timeout: ${pc?.connectionState} ${stage} ${JSON.stringify(stats)}`));
      },10000);
      client.start();
    });
  }, `tma ${p}`);
  assert.equal(result.text,'test transcript');
  for(const name of ['recognizing','thinking','synthesizing','speaking']) assert.ok(result.phases.includes(name),result.phases.join(','));
  assert.ok(received);
});


test('WebRTC proof requires real server transcription and private vote never reaches browser transcript', async t=>{
  let child, scope, text='Create a request';
  const rtc=createRtc({python:process.execPath,espeak:process.execPath,transcribe:async()=>({text}),
    handleVoice:(id,value)=>{scope=id;return value==='4821'?'Accepted':null;},
    launch(){child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough()});return child;}});
  t.after(()=>rtc.close());
  const emit=msg=>child.stdout.write(JSON.stringify(msg)+'\n');
  const answer=rtc.offer('owner',offer,()=>true);
  emit({type:'answer',sdp:'remote'});
  await answer;
  child.stdin.read();
  assert.equal(rtc.claim('owner',text),undefined);
  emit({type:'speech',id:'1',audio:'AA=='});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(rtc.claim('other',text),undefined);
  assert.equal(rtc.claim('owner',text),scope);
  assert.equal(rtc.claim('owner',text),undefined);
  child.stdin.read();
  assert.equal(rtc.challenge(scope,'### ✅ **Confirm:** four, eight, two, one.'),true);
  assert.deepEqual(JSON.parse(child.stdin.read()),{type:'private',text:'Confirm: four, eight, two, one.'});
  text='4821';
  emit({type:'speech',id:'2',audio:'AA=='});
  await new Promise(resolve=>setImmediate(resolve));
  const frames=child.stdin.read().toString().trim().split('\n').map(l=>JSON.parse(l));
  assert.deepEqual(frames,[{type:'transcript',id:'2',text:''},{type:'private',text:'Accepted'}]);
  assert.equal(rtc.claim('owner',text),undefined);
});


test('backchannel is a whole utterance and never swallows a command',()=>{
  for(const word of ['', 'Uh huh.', 'Yeah', 'Yes, yes', 'ok!', '[cough]', 'noise', '…']) assert.equal(isBackchannel(word),true,word);
  for(const word of ['ok, check the server', 'yes 4821', 'no', 'stop', 'yes, but why?']) assert.equal(isBackchannel(word),false,word);
});

test('interrupted recognition suppresses backchannels and binds the remaining text to one real turn',async t=>{
  let child,text='Uh huh.';
  const rtc=createRtc({python:process.execPath,espeak:process.execPath,transcribe:async()=>({text}),
    launch(){child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough()});return child;}});
  t.after(()=>rtc.close());
  const emit=msg=>child.stdout.write(JSON.stringify(msg)+'\n');
  const answer=rtc.offer('owner',offer,()=>true);
  emit({type:'answer',sdp:'remote'});await answer;child.stdin.read();
  const tail='Important ending.';
  const speak=async(interrupted)=>{
    emit({type:'speech',id:'1',audio:'AA==',interrupted,tail});
    await new Promise(resolve=>setImmediate(resolve));
    return JSON.parse(child.stdin.read().toString());
  };
  assert.equal((await speak(true)).text,'');
  assert.equal(rtc.claim('owner',text),undefined);
  assert.equal((await speak(false)).text,'Uh huh.');
  text='Tell me more';
  assert.equal((await speak(true)).text,text);
  assert.equal(rtc.claim('wrong',text),undefined);
  assert.equal(rtc.claim('owner',text).tail,tail);
  assert.equal(rtc.claim('owner',text),undefined);
});
