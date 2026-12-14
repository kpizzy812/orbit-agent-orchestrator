import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentRegistry } from '../src/agents/agents.mjs';
import { createOrchestra } from '../src/orchestra/orchestra.mjs';
import { turnEffort } from '../src/voice/voice-turn.mjs';

function fixture() {
  const state={onboarding:{step:'done'}};
  const tasks=[];
  const bus=createOrchestra({state, owner:42, save(){}, agents:()=>['agy','claude','codex','gemini'],
    projects:()=>['app'], sessions:()=>[], memory:{context:()=>''}, notifyApproval:async()=>({message_id:12}),
    submit:(dest,prompt,meta)=>tasks.push({prompt,orchestra:meta,agentId:dest.agent})});
  bus.configure({chatId:42,threadId:0,agent:'agy'});
  const route={generation:state.orchestra.generation,leader:true};
  const delegate=(agent,extra={})=>bus.tool(route,{action:'delegate',project:'app',agent,text:'review',...extra});
  return {tasks,bus,delegate};
}

test('effort survives approval and reaches native and proxy CLI arguments without changing topic settings',async()=>{
  const {tasks,bus,delegate}=fixture();
  for(const [id,effort,proxy] of [['agy','none'],['claude','max'],['codex','high'],['codex','high',true]]) {
    const agent=createAgentRegistry(proxy ? {CODEX_CLAUDE_PROXY_URL:'http://localhost:9000'} : {}).getExact(id);
    const {id:request}=await delegate(id,{effort,approval:'Publish release'});
    await bus.approvals.decide(request,true,42);
    const selected=turnEffort(agent,tasks.at(-1),'medium');
    assert.equal(selected,effort);
    const args=agent.buildArgs({prompt:'review',effort:selected});
    if(id==='codex' && !proxy) assert.ok(args.includes('model_reasoning_effort="high"'));
    else assert.equal(args[args.indexOf('--effort')+1],effort);
    await delegate(id);
    assert.equal(turnEffort(agent,tasks.at(-1),'medium'),agent.supportsEffort?'medium':null);
  }
});

test('reject invalid levels before enqueue or approval and retain leader guardrails',async()=>{
  const {tasks,bus,delegate}=fixture();
  for(const [agent,effort] of [['codex','max'],['claude','none'],['agy','invalid'],['gemini','high'],['agy',null]]) {
    await assert.rejects(delegate(agent,{effort,approval:'release'}),/effort/);
  }
  assert.equal(tasks.length,0);
  assert.deepEqual(bus.approvals.pending(),[]);
  const role=bus.context({orchestra:{leader:true}},'');
  for(const phrase of ['approval','[QUIET]','delivery']) assert.ok(role.includes(phrase));
});
