import test from 'node:test';
import assert from 'node:assert/strict';
import { createVoiceQueue, placeVoiceTask } from '../src/voice/voice-queue.mjs';
import { createOrchestra } from '../src/orchestra/orchestra.mjs';
import { voiceTurn } from '../src/voice/voice-turn.mjs';
import { turnReader } from '../src/miniapp/web/voice.js';

const target='orchestrator';
const id=n=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;

test('a follow-up cannot turn a queued file prompt into spoken words', () => {
  const queued = [{attachments:true, prompt:'read this path', orchestra:{voice:true, callId:'a', target, seq:1, receivedAt:1}}];
  const q = createVoiceQueue({jobs:()=>({leader:{queued}}), queue:()=>queued, persist(){}, now:()=>2});
  q.interrupt('a',target,1);
  assert.equal(q.prepare('a',target,2,'and summarize').text,'and summarize');
  assert.equal(queued.length,1);
});

test('three consecutive voice turns: one pending continuation, only latest rendered and spoken',async()=>{
  const state={onboarding:{step:'done'}};
  const job={active:null,queued:[]};
  const queue=createVoiceQueue({jobs:()=>({leader:job}),queue:()=>job.queued,persist(){}});
  let counter=0;
  const bus=createOrchestra({state,voiceQueue:queue,save(){},agents:()=>['agy'], sessions:()=>[],
    memory:{finish(){}},scheduler:{},submit(dest,prompt,meta){
      const task={id:++counter,prompt,orchestra:{...meta,target:dest.id}};
      if(job.active) job.queued.push(task); else job.active=task;
      return {taskId:task.id};
    }});
  bus.configure({chatId:1,threadId:0,agent:'agy'});
  const rows=[],spoken=[];
  const reader=turnReader(()=>{const i=rows.length;return text=>{rows[i]=text;};},text=>spoken.push(text),()=>false);
  const deliver=e=>reader.update(e,target,0);
  const send=async(seq,text)=>{
    reader.select(id(seq));
    return bus.talk({targets:[target],text,callId:'a',seq,requestId:id(seq)});
  };
  await send(1,'In dialog');
  const first=job.active;
  const stream=voiceTurn(first,deliver);
  await send(2,'I want it fast');
  queue.interrupt('a',target,2);
  await send(3,'to discuss tasks');
  queue.interrupt('a',target,1); // late request must not cancel the newest turn
  assert.equal(first.orchestra.superseded,true);
  assert.equal(job.queued.length,1);
  assert.equal(job.queued[0].prompt,'I want it fast\nto discuss tasks');
  stream.finish('Outdated.');
  await bus.finish(first,'c','Outdated.',true);
  const last=job.queued[0];
  deliver({target,turn:'2',requestId:id(2),text:'Late SSE.',done:true});
  const live=voiceTurn(last,deliver);
  live.block('Current.');
  live.finish('Current.');
  await bus.finish(last,'c','Current.',true);
  const events=bus.snapshot().events;
  assert.equal(events.length,1);
  deliver({...events[0],done:true});
  assert.deepEqual(rows,['Current.']);
  assert.deepEqual(spoken,['Current.']);
  assert.deepEqual(await bus.talk({targets:[target],text:'late',callId:'a',seq:2,requestId:id(2)}),{ok:true,superseded:true});
});

test('interrupt fences unrendered replies and isolates other calls, text, meetings and approvals',()=>{
  const meta={voice:true,callId:'a',target,seq:1,receivedAt:5};
  const other=[{}, {callId:'b'}, {target:'worker'}, {meeting:'room'}, {automatic:true}, {ownerApproval:{}}];
  const queued=[{prompt:'text'},...other.map(extra=>({prompt:'part',orchestra:{...meta,...extra}}))];
  const job={active:{orchestra:{...meta}},queued};
  const queue=createVoiceQueue({jobs:()=>({leader:job}),queue:()=>queued,persist(){},now:()=>6});
  queue.interrupt('a',target,1);
  assert.equal(queued.length,6);
  assert.ok(job.active.orchestra.superseded);
  const reader=turnReader(()=>assert.fail('stale render'),()=>assert.fail('stale speech'));
  reader.select(id(1)); reader.select(null);
  reader.update({turn:'1',requestId:id(1),target,text:'old',done:true},target,0);
});

test('an owner turn that took in a forwarded one stays marked as carrying foreign text',()=>{
  const turn=(id,extra={})=>({id,jobKey:'l',prompt:`p${id}`,orchestra:{leader:true,target:'orchestrator'},...extra});
  const queue=[turn(1,{foreign:true})], next=turn(2);
  placeVoiceTask(queue,next);
  assert.deepEqual([queue.length,next.foreign],[1,true]);
});
