import test from 'node:test';
import assert from 'node:assert/strict';
import { parseVote, signVoicePost, verifyVoicePost } from '../src/voice/voice-approval.mjs';
import { createOrchestra } from '../src/orchestra/orchestra.mjs';
import { createJarvis } from '../src/voice/jarvis.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const owner=123;
const channel='@demo_channel';
const dm={chat:{type:'private',id:owner},from:{id:owner}};
const request={action:'delegate',project:'demo',agent:'agy',approval:'Ship the test release',text:'Ship the test release'};
function spoken(text) {
  const result=parseVote(text.split('digits: ').at(-1));
  assert.match(result.digits,/^[1-9]\d{3}$/);
  return result.digits;
}
function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'approval-voice-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const state={onboarding:{step:'done'}};
  const tasks=[],prompts=[],cards=[],posts=[],edits=[],out=[];
  let time=1000,jarvis;
  const bus=createOrchestra({state,owner,now:()=>time,save(){},agents:()=>['agy'],projects:()=>['demo'],scheduler:{list:()=>[]},
    sessions:()=>[{project:'demo',agent:'agy',id:'s'}],memory:{context:()=>''},
    notifyApproval:async a=>{cards.push(a);return {message_id:cards.length};},updateCard:a=>edits.push(a.status),
    deliverChallenge:({scope,shortcutId},text)=>{prompts.push(text);return shortcutId?jarvis.challenge(shortcutId,text):scope==='rtc';},
    posts:{preview:()=>({channel,text:'Post',previewId:42}),publish:async a=>{posts.push(a);return {message_id:77};}},
    submit:async(dest,text,meta)=>{
      if(meta.shortcutId){
        const result=await bus.tool(meta,request);
        assert.ok(!result.voiceCode);
        jarvis.complete(meta.shortcutId,'model answer',true);
      } else tasks.push({dest,text,meta});
    }});
  bus.configure({chatId:owner,threadId:0,agent:'agy'});
  const route={leader:true,generation:state.orchestra.generation,voice:true,voiceScope:'rtc'};
  jarvis=createJarvis({dir,owner,url:'https://example.invalid/',orchestra:bus,send:(_,__,text)=>out.push(text)});
  return {state,jarvis,bus,tasks,cards,posts,prompts,route,out,edits,advance:ms=>time+=ms};
}

test('closed grammar accepts only exact decisions including digit pairs and spoken English',()=>{
  for(const s of ['4821','48 21','4-8-2-1','yes, 4821','confirm code 48-21!','code four eight two one','forty eight twenty one']) {
    assert.deepEqual(parseVote(s),{digits:'4821',approve:true});
  }
  for(const s of ['cancel 4821','reject code 48 21']) assert.deepEqual(parseVote(s),{digits:'4821',approve:false});
  for(const s of ['do not confirm 4821','no need 4821','yes 4821 cancel','reply 4821','4821?','48212','4821 and more','no 4821']) assert.equal(parseVote(s),null);
});

test('opt in, owner scope, deny injection, one claim across concurrent button and spoken vote',async t=>{
  const {bus,route,tasks,edits,prompts}=fixture(t);
  const a=bus.approvals;
  await bus.tool(route,request);
  a.enableVoice(true);
  await bus.tool({...route,voiceScope:undefined},{...request,voiceScope:'rtc'});
  assert.equal(prompts.length,0);
  const result=await bus.tool(route,request);
  assert.equal(result.voicePrompted,true);
  assert.equal(result.voiceCode,undefined);
  const code=spoken(prompts[0]);
  await assert.rejects(bus.tool(route,{action:'confirm',code}));
  await a.handleVoice('other',code);
  await a.handleVoice('rtc','do not confirm '+code);
  assert.equal(tasks.length,0);
  await Promise.all([a.handleVoice('rtc','yes '+code),a.decide(result.id,true,owner),a.handleVoice('rtc',code)]);
  assert.equal(tasks.length,1);
  assert.deepEqual(edits,['cancelled','cancelled','approved']); // the same request asked again replaces its card
  assert.equal(tasks[0].meta.ownerApproval.id,result.id);
});

test('expired or exhausted code leaves Telegram available; cancellation and stale generations do not launch',async t=>{
  const {bus,route,tasks,prompts,advance}=fixture(t);
  const a=bus.approvals;
  a.enableVoice(true);
  const first=await bus.tool(route,{...request,action:'send',target:'s'});
  const expired=spoken(prompts.at(-1));
  advance(300000);
  await a.handleVoice('rtc',expired);
  const second=await bus.tool(route,request);
  const code=spoken(prompts.at(-1));
  for(let i=0;i<3;i++) await a.handleVoice('rtc','0000');
  await a.handleVoice('rtc',code);
  assert.equal(tasks.length,0);
  assert.equal(a.pending().length,2);
  await a.decide(first.id,true,owner);
  await a.decide(second.id,true,owner);
  assert.equal(tasks.length,2);
  await bus.tool(route,request);
  assert.equal(await a.handleVoice('rtc','reject '+spoken(prompts.at(-1))),'Cancelled.');
  await bus.tool(route,request);
  bus.disable();
  await a.handleVoice('rtc',spoken(prompts.at(-1)));
  assert.equal(tasks.length,2);
});

test('shortcut votes intercepted before model dispatch; no plaintext code returned to model',async t=>{
  const {jarvis,out,prompts,tasks,cards}=fixture(t);
  await jarvis.command(dm,'');
  const auth=out[0].match(/Bearer [\w-]{43}/)[0];
  await jarvis.command(dm,'codes on');
  const ask=text=>jarvis.ask(auth,{text},false);
  const code=spoken((await ask('create a request')).reply);
  assert.equal(prompts.length,1);
  await assert.rejects(jarvis.ask('invalid',{text:code},false),{status:401});
  await ask('do not confirm '+code);
  assert.equal(tasks.length,0);
  assert.match((await ask('code '+code)).reply,/Code accepted/);
  await ask(code);
  assert.equal(cards.length,1);
  assert.equal(tasks.length,1);
});

test('voice post is single-use; forged or mismatched gateway proofs fail',async t=>{
  const {bus,route,posts,prompts}=fixture(t);
  bus.approvals.enableVoice(true);
  const result=await bus.tool(route,{action:'publish_post',mode:'channel',channel,text:'Post'});
  const code=spoken(prompts.at(-1));
  assert.equal(posts.length,0);
  assert.match(await bus.approvals.handleVoice('rtc',code),/published/);
  await bus.approvals.decide(result.id,true,owner);
  assert.equal(posts.length,1);
  const record={...posts[0],status:'publishing'};
  const sig=signVoicePost(record,'test');
  const used=new Map();
  const check=(a,s)=>verifyVoicePost(a,s,'test',used,1000);
  assert.equal(check(record,null),false);
  assert.equal(check({...record,text:'different'},sig),false);
  assert.equal(check({...record,channel:'@other_channel'},sig),false);
  assert.equal(check(record,sig),true);
  assert.equal(check(record,sig),false);
});
