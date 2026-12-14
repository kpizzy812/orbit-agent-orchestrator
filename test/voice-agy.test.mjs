import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createVoiceAgy } from '../src/voice/voice-agy.mjs';
import { createAgentRegistry } from '../src/agents/agents.mjs';

// Real subprocess and pipes; no credentials, provider or external network.
const fake = `
const lines = require('node:readline').createInterface({input:process.stdin});
const send = obj => console.log(JSON.stringify(obj));
const conversation_id=process.argv[1] || 'conv';
send({event:'init', conversation_id});
let count = 0;
lines.on('line', line => {
  const {event,message}=JSON.parse(line);
  if(event !== 'user') process.exit(3);
  const text = message.content;
  if(text==='crash') process.exit(4);
  if(text==='hang') return;
  send({event:'step_update',step_update:{step_type:'agent_response',text_delta:text}});
  send({event:'result',result:{conversation_id,status:'SUCCESS',response:++count+':'+text}});
});`;

function setup(t, idleMs=5000) {
  const children=[];
  const pool=createVoiceAgy({idleMs,closeGraceMs:200,launch(...args){
    const child=spawn(...args);
    children.push({child,exit:once(child,'close')});
    return child;
  }});
  t.after(()=>pool.shutdown());
  const run=(prompt,overrides={})=>pool.run({call:'a',key:'model1',conv:'conv',prompt,
    create:()=>({command:process.execPath,args:['-e',fake,overrides.conv || 'conv'],options:{env:{}}}), ...overrides});
  return {children,pool,run};
}
async function read({child},code=0) {
  let body='';
  child.stdout.on('data',data=>body+=data);
  assert.equal((await once(child,'close'))[0],code);
  return body.trim().split('\n').filter(Boolean).map(line=>JSON.parse(line));
}

test('agy warm stream uses one process and isolated turn output; late kill cannot hit the next turn',async t=>{
  const {children,pool,run}=setup(t);
  const first=run('one\ntwo',{conv:null});
  assert.equal(run('concurrent'),null);
  assert.equal((await read(first)).at(-1).result.response,'1:one\ntwo');
  const next=run('three');
  first.child.kill('SIGKILL');
  const events=await read(next);
  assert.deepEqual(events.map(x=>x.event),['step_update','result']);
  assert.equal(events.at(-1).result.response,'2:three');
  assert.equal(children.length,1);
  pool.endCall('a');
  await children[0].exit;
  assert.equal(run('late'),null);
});

test('model, call and conversation changes or text retire the warm process',async t=>{
  const {run,children}=setup(t);
  await read(run('one'));
  await read(run('two',{key:'model2'}));
  await read(run('three',{key:'model2',call:'b'}));
  await read(run('four',{key:'model2',call:'b',conv:'different'}));
  assert.equal(run('text',{call:null,conv:'different'}),null);
  await Promise.all(children.map(p=>p.exit));
  assert.equal(children.length,4);
});

test('timeout, crash, end during a turn and worker shutdown clean up subprocesses',async t=>{
  const {pool,children,run}=setup(t,30);
  await read(run('idle'));
  await children[0].exit;
  await read(run('crash'),1);
  assert.equal(children.length,2);
  const active=run('finish');
  pool.endCall('a');
  await read(active);
  await children[2].exit;
  const hung=read(run('hang',{call:'b'}),1);
  pool.shutdown();
  await hung;
  await children[3].exit;
});

test('ordinary agy requests retain single-shot arguments; warm prompts only go to stdin',()=>{
  const agent=createAgentRegistry().getExact('agy');
  const args={prompt:'hello',convId:'demo',effort:'low'};
  assert.equal(agent.buildArgs(args)[1],'hello');
  const warm=agent.buildArgs({...args,warmVoice:true});
  assert.ok(!warm.includes('hello'));
  assert.equal(warm[warm.indexOf('--input-format')+1],'stream-json');
  assert.equal(warm[warm.indexOf('--conversation')+1],'demo');
});


test('closed call bounds active grace while unrelated text leaves the voice process alone',async t=>{
  const {pool,run,children}=setup(t);
  await read(run('one'));
  assert.equal(run('unrelated',{call:null,conv:'other'}),null);
  const pending=read(run('hang'),1);
  pool.endCall('a');
  await pending;
  await children[0].exit;
  assert.equal(children.length,1);
});
