import test from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hasMp3Header } from '../src/voice/shortcut-mp3.mjs';
import { createJarvis } from '../src/voice/jarvis.mjs';
import { createTmaServer } from '../src/miniapp/tma-server.mjs';

const owner=123;
const dm={chat:{type:'private',id:owner},from:{id:owner}};
async function setup(t, overrides={}) {
  const dir=mkdtempSync(join(tmpdir(),'jarvis-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const sent=[],jobs=[];
  const config={dir,owner,url:'https://example.invalid/',send:(...args)=>sent.push(args),
    orchestra:{enabled:()=>true,leader:()=>({id:'orchestrator'}),dispatch:(dest,text,meta)=>{
      jobs.push({dest,text,meta});
      jarvis.complete('other','wrong',true);
      jarvis.complete(meta.shortcutId,'Correct answer',true);
    }},tts:{speak:(reply,voice)=>Buffer.from('RIFF'+voice+reply)},...overrides};
  const jarvis=createJarvis(config);
  const server=createTmaServer({botToken:'test',ownerId:owner,webDir:'tma',api:{jarvis}});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  const base=`http://127.0.0.1:${server.address().port}`;
  const request=(auth,body,path='/api/voice/shortcut',accept='application/json')=>fetch(base+path,{
    method:body?'POST':'GET',headers:{authorization:auth,accept,'content-type':'application/json'},body:body ? JSON.stringify(body) : undefined});
  const issue=async()=>{await jarvis.command(dm,'');return sent.at(-1)[2].match(/Bearer [\w-]{43}/)[0];};
  return {jarvis,config,dir,sent,jobs,request,issue};
}

test('private issuance only, hash survives restart, token cannot authorize unrelated API, rotation and revocation',async t=>{
  const {jarvis,config,dir,sent,request,issue}=await setup(t);
  await jarvis.command({...dm,chat:{type:'group',id:-1}},'new');
  await jarvis.command({...dm,from:{id:5}},'new');
  assert.equal(sent.length,0);
  const auth=await issue();
  assert.ok(sent.at(-1)[3].protect_content);
  const file=join(dir,'jarvis.sha256');
  assert.equal(statSync(file).mode&0o777,0o600);
  assert.equal(readFileSync(file).length,32);
  assert.ok(createJarvis(config).authorized(auth));
  await jarvis.command(dm,'');
  assert.ok(!sent.at(-1)[2].includes(auth));
  assert.equal((await request(auth,null,'/api/state')).status,401);
  assert.equal((await request('Bearer wrong',{text:'x'})).status,401);
  await jarvis.command(dm,'new');
  assert.ok(!jarvis.authorized(auth));
  const next=sent.at(-1)[2].match(/Bearer [\w-]{43}/)[0];
  assert.ok(jarvis.authorized(next));
  await jarvis.command(dm,'off');
  assert.ok(!createJarvis(config).authorized(next));
});

test('Siri JSON, authenticated single-use audio link and direct WAV via accept or query',async t=>{
  const {issue,request,jobs}=await setup(t);
  const auth=await issue();
  const body={text:'Hello',voice:'irina',approval:true};
  const {reply,audioUrl}=await (await request(auth,body)).json();
  assert.equal(reply,'Correct answer');
  assert.equal(jobs[0].dest.id,'orchestrator');
  assert.ok(jobs[0].meta.voice && !jobs[0].meta.noForward && !jobs[0].meta.ownerApproval);
  const path=new URL(audioUrl).pathname;
  assert.equal((await request('wrong',null,path)).status,401);
  assert.match(await (await request(auth,null,path)).text(),/^RIFFirina/);
  assert.equal((await request(auth,null,path)).status,404);
  for(const [suffix,accept] of [['?format=audio','*/*'],['','audio/*']]) {
    const r=await request(auth,{...body,text:'Another request '+accept},'/api/voice/shortcut'+suffix,accept);
    assert.equal(r.headers.get('content-type'),'audio/wav');
    assert.match(await r.text(),/^RIFFirina/);
  }
  assert.equal((await request(auth,{text:' '})).status,400);
  assert.equal((await request(auth,{text:'ok',voice:'other'})).status,400);
});

test('Shortcut cleans once before JSON, one-use audio, direct audio and the dialog mirror',async t=>{
  const raw='🎤 '+ 'request? '.repeat(200)+'\n**Done.** `release_id` [here](https://example.invalid).\nLesson: internal';
  const expected='Done. release_id here.';
  const mirrored=[];
  const {issue,request,jarvis}=await setup(t,{
    orchestra:{enabled:()=>true,leader:()=>({}),quickReply:q=>q==='quick' ? raw : null,
      dispatch:(_,__,meta)=>jarvis.complete(meta.shortcutId,raw,true)},
    onExchange:(_,reply)=>mirrored.push(reply),
  });
  const auth=await issue();
  const {reply,audioUrl}=await (await request(auth,{text:'usual',voice:'irina'})).json();
  assert.equal(reply,expected);
  assert.equal(await (await request(auth,null,new URL(audioUrl).pathname)).text(),'RIFFirina'+expected);
  const direct=await request(auth,{text:'quick',voice:'irina'},'/api/voice/shortcut?format=audio');
  assert.equal(await direct.text(),'RIFFirina'+expected);
  assert.deepEqual(mirrored,[expected,expected]);
});

test('retries in flight are silent and a different request still encounters backpressure',async t=>{
  const {issue,jarvis}=await setup(t,{orchestra:{enabled:()=>true,leader:()=>({}),dispatch:(_,__,meta)=>{
    setImmediate(()=>jarvis.complete(meta.shortcutId,'done',true));
  }}});
  const auth=await issue();
  const first=jarvis.ask(auth,{text:'My request'},false);
  assert.ok(hasMp3Header(await jarvis.ask(auth,{text:'MY  REQUEST?'},true)));
  assert.equal((await first).reply,'done');
});

test('short local status does not launch a CLI and is logged without prompt or token',async t=>{
  const stats=[];
  const {issue,jarvis}=await setup(t,{log:entry=>stats.push(entry),orchestra:{enabled:()=>true,quickReply:()=> 'Online'}});
  const auth=await issue();
  const answer=await jarvis.ask(auth,{text:'connection check'},false);
  assert.equal(answer.reply,'Online');
  assert.equal(stats[0].llmMs,0);
  assert.deepEqual(Object.keys(stats[0]).sort(),['brain','bytes','deduped','event','format','llmMs','totalMs','ttsMs','ttsProvider']);
});

test('Siri rejects overlapping requests and expires unstarted turns',async t=>{
  const {issue,jarvis}=await setup(t,{timeout:80,orchestra:{enabled:()=>true,leader:()=>({}),dispatch:()=>{}}});
  const auth=await issue();
  const first=jarvis.ask(auth,{text:'wait'},false);
  const rejected=assert.rejects(first,{status:504});
  await assert.rejects(jarvis.ask(auth,{text:'busy'},false),{status:429});
  await rejected;
});


test('private command → authenticated HTTP → real warm worker queue → Piper MP3',{
  skip:process.getuid?.()!==0 || !process.env.RTC_PYTHON || !process.env.RTC_PIPER_DIR || !process.env.RTC_ESPEAK,
  timeout:20000,
},async t=>{
  const tmp=mkdtempSync(join(tmpdir(),'shortcut-worker-'));
  const projects=join(tmp,'projects');
  mkdirSync(projects);
  const cli=join(tmp,'agent.mjs');
  writeFileSync(cli,`#!/usr/bin/env node
import {createInterface} from 'node:readline';
import {appendFileSync} from 'node:fs';
if (!process.argv.includes('--input-format')) process.exit(1);
console.log(JSON.stringify({event:'init',conversation_id:'test-jarvis'}));
for await (const line of createInterface({input:process.stdin})) {
  const prompt=JSON.parse(line).message.content;
  appendFileSync(process.env.HOME+'/runs',process.pid+' '+prompt.length+'\\n');
  console.log(JSON.stringify({event:'result',result:{conversation_id:'test-jarvis',status:'SUCCESS',response:prompt.includes('Siri dictation') ? '🎤 What is up?\\n— ✅ **All** [done](https://site.invalid).' : '[QUIET]'}}));
}
`,{mode:0o700});
  const portServer=createServer();
  portServer.listen(0,'127.0.0.1');
  await once(portServer,'listening');
  const {port}=portServer.address();
  await new Promise(resolve=>portServer.close(resolve));
  const {PATH,RTC_PYTHON,RTC_PIPER_DIR,RTC_ESPEAK}=process.env;
  const child=spawn(process.execPath,[resolve('src/bot/bot.mjs')],{cwd:tmp,stdio:['ignore','ignore','pipe','ipc'],env:{
    PATH,RTC_PYTHON,RTC_ESPEAK,RTC_PIPER_DIR,HOME:tmp,AGY_WORKER_MODE:'1',AGY_ADMIN_MODE:'1',OWNER_ID:String(owner),
    AGY_ADMIN_ENV_FILE:join(tmp,'empty.env'),AGY_BOT_DATA_DIR:tmp,PROJECTS_DIR:projects,AGY_BIN:cli,
    DEFAULT_AGENT:'agy',TMA_URL:'https://example.invalid',TMA_HOST:'127.0.0.1',TMA_PORT:String(port),
  }});
  t.after(async()=>{
    if(child.exitCode===null){const exited=once(child,'exit');child.kill();await exited;}
    rmSync(tmp,{recursive:true,force:true});
  });
  const token=Promise.withResolvers();
  const mirrors=[];
  const send=text=>child.send({type:'update',update:{message:{...dm,text,message_id:7}}});
  child.on('message',m=>{
    if(m.type!=='request') return;
    child.send({type:'response',id:m.id,result:{ok:true,result:{message_id:m.id}}});
    if(m.payload.disable_notification && m.payload.text?.includes('🎤')) mirrors.push(m.payload);
    if(m.payload.text?.includes('Orchestrator ·')) send('/jarvis');
    const auth=m.payload.text?.match(/Bearer [\w-]{43}/)?.[0];
    if(auth) token.resolve(auth);
  });
  send('/orchestrator on');
  const authorization=await token.promise;
  for (const text of ['Check','Tell me about the project']) {
    const response=await fetch(`http://127.0.0.1:${port}/api/voice/shortcut`,{method:'POST',headers:{authorization,accept:'audio/*'},body:JSON.stringify({text})});
    assert.equal(response.status,200);
    assert.equal(response.headers.get('content-type'),'audio/mpeg');
    assert.ok(hasMp3Header(Buffer.from(await response.arrayBuffer())));
  }
  const runs=readFileSync(join(tmp,'runs'),'utf8').trim().split('\n').map(line=>line.split(' ').map(Number));
  assert.equal(mirrors.length,2);
  assert.ok(mirrors[0].text.includes('Check') && mirrors[1].text.includes('Tell me about the project'));
  assert.ok(mirrors.every(m=>m.text.includes('All done.')));
  assert.equal(runs.length,2);
  assert.equal(runs[0][0],runs[1][0]);
  assert.ok(runs.every(([,length])=>length<4000));
});

test('normalized consecutive duplicates return silence without LLM or TTS, expire, and log only numbers and flags',async t=>{
  const stats=[];
  let time=0,syntheses=0;
  const {request,issue,jobs,jarvis}=await setup(t,{now:()=>time,log:x=>stats.push(x),tts:{speak(){syntheses++;return Buffer.from('RIFF');}}});
  const auth=await issue();
  const send=text=>request(auth,{text},'/api/voice/shortcut','audio/mpeg');
  await send('Test phrase!');
  time+=89000;
  const duplicate=await send(' test   PHRASE... ');
  assert.equal(duplicate.headers.get('content-type'),'audio/mpeg');
  assert.ok(hasMp3Header(Buffer.from(await duplicate.arrayBuffer())));
  assert.equal(jobs.length,1);
  assert.equal(syntheses,1);
  assert.ok(stats[1].deduped && stats[1].llmMs===0 && stats[1].ttsMs===0 && stats[1].bytes>0);
  assert.ok(!JSON.stringify(stats).includes('phrase'));
  time+=90001;
  await send('Test phrase');
  await send('Another');
  await send('Test phrase');
  assert.equal(jobs.length,4);
  assert.equal(new Set(jobs.map(x=>x.meta.callId)).size,1);
  assert.ok(jobs[0].meta.callId && !jobs[0].meta.callId.includes(auth.slice(7)));
  await jarvis.command(dm,'off');
  const next=await issue();
  await request(next,{text:'Test phrase'});
  assert.notEqual(jobs.at(-1).meta.callId,jobs[0].meta.callId);
});
