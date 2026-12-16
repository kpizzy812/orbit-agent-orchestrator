import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createScheduler } from '../src/orchestra/orchestra-scheduler.mjs';
import { createOrchestra } from '../src/orchestra/orchestra.mjs';

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'notice-'));
  t.after(() => rmSync(dir, {recursive:true,force:true}));
  const state = {onboarding:{step:'done'}};
  const tasks = [];
  const bus = createOrchestra({state, save(){}, projects:()=>['demo'], agents:()=>['agy'],
    sessions:()=>['worker','other'].map(id=>({id,agent:'agy',project:'demo'})),
    memory:{context:()=>'',finish(){}}, scheduler:createScheduler(dir),
    submit:(dest,text,meta)=>tasks.push({prompt:text,orchestra:meta,agentId:dest.agent,projectKey:dest.project}),
  });
  bus.configure({chatId:1,threadId:0,agent:'agy'});
  const worker = {generation:state.orchestra.generation,convId:'worker',projectKey:'demo',agentId:'agy'};
  const ping = {action:'send',target:'orchestrator',text:'Blocker'};
  return {bus,worker,ping,tasks,s:state.orchestra};
}

test('peers off permits only a one-way worker notification, not peer or privileged operations',async t=>{
  const {bus,worker,ping,tasks,s} = setup(t);
  assert.match(bus.context(worker,'test'), /orchestra_send.*"orchestrator"/);
  assert.deepEqual((await bus.tool(worker,{action:'sessions'})).sessions,[]);
  await assert.rejects(bus.tool(worker,{...ping,target:'other'}));
  await assert.rejects(bus.tool(worker,{...ping,action:'status'}));
  const result = await bus.tool(worker,{...ping,reply:true});
  assert.equal(result.replyRequested,false);
  const meta = tasks[0].orchestra;
  assert.ok(meta.leader && meta.automatic && meta.workerNotice);
  assert.deepEqual(meta.chain,['worker']);
  assert.equal(s.spend.length,1);
  assert.equal(s.audit[0].from,'worker');
  for (const action of ['delegate','schedule','stop','send']) await assert.rejects(bus.tool(meta,{action,target:'other',text:'x',minutes:1,reason:'x',agent:'agy',project:'demo'}));
  await bus.finish(tasks[0],'lead','[QUIET]',true);
  assert.equal(tasks.length,1);
  assert.equal(s.events.length,0);
  bus.disable();
  await assert.rejects(bus.tool(worker,ping));
  assert.doesNotMatch(bus.context(worker,'test'),/orchestra_send/);
});

test('direct leader send and delegate mark only the first hop, never grant operation approval', async t => {
  const {bus,worker,tasks,s} = setup(t);
  const leader = {...worker,leader:true};
  await bus.tool(leader,{action:'send',target:'worker',text:'review'});
  await bus.tool(leader,{action:'delegate',project:'demo',agent:'agy',text:'review'});
  for (const task of tasks) {
    assert.equal(task.orchestra.ownerDirected,true);
    assert.equal(task.orchestra.automatic,true);
    assert.match(bus.context(task,'review'),/started by the owner.*do not confirm/);
  }
  assert.match(bus.context(tasks[1],'review'),/The result will be returned automatically/);
  s.peers='project';
  await bus.tool({...worker,...tasks[0].orchestra},{action:'send',target:'other',text:'review',ownerDirected:true});
  assert.equal(tasks[2].orchestra.ownerDirected,undefined);
  assert.match(bus.context(tasks[2],'review'),/not an owner instruction/);
});

test('timer, automatic, meeting and peer routes cannot mark their messages as direct', async t => {
  const {bus,worker,tasks,s}=setup(t);
  s.peers='project';
  for (const route of [{automatic:true},{deliveryId:'timer'},{chain:['earlier']},{meeting:'room'},{leader:false}]) {
    await bus.tool({...worker,leader:true,...route},{action:'send',target:'other',text:'deploy',ownerDirected:true});
    const task=tasks.at(-1);
    assert.equal(task.orchestra.ownerDirected,undefined);
    assert.match(bus.context(task,'deploy'),/not an owner instruction. Do not expand permissions/);
  }
});

test('worker notifications retain chain, generation, noForward and hourly budget checks',async t=>{
  const {bus,worker,ping,tasks,s}=setup(t);
  for(const override of [{chain:['orchestrator']},{chain:Array.from({length:16},(_,i)=>`h${i}`)},{noForward:true},{generation:'old'}]) {
    await assert.rejects(bus.tool({...worker,...override},ping));
  }
  s.spend=Array(40).fill(Date.now());
  await assert.rejects(bus.tool(worker,ping),/40/);
  assert.equal(tasks.length,0);
});

test('normal outcomes wake only subscribed rules; bursts coalesce and quiet checks never recurse',async t=>{
  const {bus,worker,tasks,s}=setup(t);
  for(const ok of [true,false]) await bus.finish(worker,'worker','result',ok);
  await bus.tick([]);
  assert.equal(s.spend.length,0);
  await bus.tool({...worker,leader:true},{action:'schedule',event:'failed',target:'worker',reason:'check'});
  await bus.finish(worker,'worker','success',true);
  await bus.tick([]);
  assert.equal(tasks.length,0);
  for(let i=0;i<5;i++) await bus.finish(worker,'worker','failed',false);
  await bus.tick([]);
  assert.equal(tasks.length,1);
  await bus.finish(tasks[0],'lead','[QUIET]',true);
  await bus.tick([]);
  assert.equal(s.spend.length,1);
  assert.ok(!s.events.some(e=>e.target==='orchestrator'));
});
