import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { createOrchestra } from '../src/orchestra/orchestra.mjs';
import { connectOrchestra } from '../src/orchestra/orchestra-bot.mjs';
import { createAgentRegistry } from '../src/agents/agents.mjs';
import { recordQuotaHold } from '../src/bot/quota-pause.mjs';
import { detectLimit } from '../src/bot/limit-queue.mjs';

// Real worker, socket, SQLite and queue. Replace only Telegram and the model.
test('orchestrator delegates via CLI, injects memory and resumes on reply', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-'));
  const projects = path.join(home, 'projects');
  const dir = path.join(home,'.local/share/agy-bot');
  fs.mkdirSync(dir,{recursive:true});
  fs.mkdirSync(path.join(projects,'demo'),{recursive:true});
  fs.mkdirSync(path.join(projects,'control'));
  const stateFile = path.join(dir,'state.json');
  // Recovery bypasses enqueueTask. Neither a deleted project nor an old root
  // task may launch, even with a valid project now selected in the DM.
  const stale = projectKey => ({jobKey:'stale', chatId:123, threadId:0, agentId:'agy',
    projectKey, workdir:path.join(projects,projectKey), prompt:'stale', displayTitle:'stale'});
  fs.writeFileSync(stateFile, JSON.stringify({currentProject:'control',onboarding:{step:'done'},
    jobs:{stale:{active:stale('removed'), queued:[stale('_root')]}}}));
  const cli = path.join(home,'cli.mjs');
  fs.writeFileSync(cli, `#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
const codex = process.argv[2] === 'exec';
const prompt = codex ? process.argv.at(-1) : process.argv[process.argv.indexOf('-p')+1];
import fs from 'node:fs';
fs.appendFileSync(process.env.HOME+'/runs',process.cwd()+'\\n');
if (codex) {
  fs.writeFileSync(process.env.HOME+'/codex-args',JSON.stringify(process.argv.slice(2,-1)));
  console.log(JSON.stringify({type:'thread.started',thread_id:'executor'}));
  console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:prompt.includes('My goal') ? 'executor reply' : 'no memory'}}));
  console.log(JSON.stringify({type:'turn.completed'}));
} else {
  console.log(JSON.stringify({event:'init', conversation_id:'brain'}));
  let response = 'unexpected';
  if (prompt.endsWith('delegate now')) {
    execFileSync(process.execPath, [${JSON.stringify(path.resolve('scripts/orchestra-call.mjs'))}], {input:JSON.stringify({action:'delegate',project:'demo',text:'check my goal'})});
    response = 'accepted';
  } else if (process.argv.includes('brain') && prompt.includes('executor reply')) response = 'final answer';
  console.log(JSON.stringify({event:'result',result:{response,conversation_id:'brain'}}));
}
`,{mode:0o700});
  const child = spawn(process.execPath,[path.resolve('src/bot/bot.mjs')],{cwd:home,env:{ HOME:home, PATH:process.env.PATH, OWNER_ID:'123', AGY_BIN:cli, CODEX_BIN:cli, DEFAULT_AGENT:'agy', PROJECTS_DIR:projects, AGY_WORKER_MODE:'1' },stdio:['ignore','ignore','pipe','ipc']});
  t.after(async()=>{
    if (child.exitCode === null) await new Promise(resolve=>{child.once('exit',resolve);child.kill();});
    fs.rmSync(home,{recursive:true,force:true});
  });
  let errors='';
  child.stderr.on('data',d=>errors+=d);
  child.on('message',m=>{ if(m.type==='request') child.send({type:'response',id:m.id,result:{ok:true,result:{message_id:m.id}}}); });
  for(const text of ['/memory global goal My goal','/orchestrator on','/o delegate now']) child.send({type:'update',update:{message:{chat:{id:123,type:'private'},from:{id:123},text,message_id:7}}});
  let state;
  for(let i=0;i<200;i++) {
    await delay(30);
    state=JSON.parse(fs.readFileSync(stateFile));
    if(state.orchestra?.events.length>=3 && !Object.keys(state.jobs).length) break;
  }
  assert.ok(state.orchestra?.events.some(e=>e.target==='orchestrator' && e.text==='final answer'), errors+JSON.stringify(state.orchestra));
  assert.equal(state.jobs.stale, undefined);
  assert.deepEqual(fs.readFileSync(path.join(home,'runs'),'utf8').trim().split('\n'),
    ['control','demo','control'].map(name=>path.join(projects,name)));
  assert.equal(state.conversations['demo:codex'],undefined);
  const args = JSON.parse(fs.readFileSync(path.join(home,'codex-args'),'utf8'));
  assert.equal(args[args.indexOf('-m') + 1], 'gpt-6.2-sol');
  assert.ok(args.includes('model_reasoning_effort="high"'));
});

test('little of the Claude week left: unnamed work goes to Codex, a named agent or model is kept, a code-only project never gets the visual model by itself', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-low-'));
  const state = { onboarding:{ step:'done' }, contexts:{}, jobs:{}, history:{} };
  const registry = createAgentRegistry({ CODEX_BIN:'/bin/true' });
  const ids = { getExact:id => registry.getExact(id), list:() => ['claude','agy','codex'].map(id => ({ id, resolvedBin:'/bin/true' })) };
  const ctx = { chatId:42, threadId:0, models:{ codex:'gpt-6.3-astra' }, efforts:{}, convId:null };
  const launches = [];
  let week = { claude:0.1, codex:0.9 }, limited = false;
  const api = connectOrchestra({ state, dir, owner:42, registry:ids, save() {}, getCtx:() => ctx, getProjectDir:() => dir, listProjects:() => ['demo','plain'], activeJobs:new Map(),
    providerLimited:id => id === 'codex' && limited, codeModelOnly:project => project === 'plain', usage:{ mode:'off', weekLeft:() => week },
    enqueueTask(context, data) {
      const task = { ...data, agentId:data.agentIdOverride, projectKey:data.projectKeyOverride };
      launches.push({ agent:task.agentId, ...api.launch(task, ids.getExact(task.agentId), context) });
      return { queued:false };
    } });
  t.after(() => { api.close(); fs.rmSync(dir, { recursive:true, force:true }); });
  api.configure({ chatId:42, threadId:0, agent:'agy' });
  const route = { generation:state.orchestra.generation, leader:true };
  const delegate = async extra => { await api.tool(route, { action:'delegate', project:'demo', text:'Fix the form', ...extra }); return launches.at(-1); };
  const prompt = () => api.context({ id:1, prompt:'plan the work', agentId:'agy', projectKey:'_root', orchestra:{ generation:state.orchestra.generation, leader:true } }, 'plan the work', null, null);
  assert.equal((await delegate()).agent, 'codex');
  assert.equal((await delegate({ agent:'claude' })).agent, 'claude');
  assert.match(prompt(), /Only 10% of the Claude week is left/);
  for (const [next, off] of [[{ claude:0.2, codex:0.9 }, false], [{ claude:null, codex:0.9 }, false], [{ claude:0.1, codex:0.05 }, false], [{ claude:0.1, codex:0.9 }, true]]) {
    week = next; limited = off;
    assert.doesNotMatch(prompt(), /Claude week is left/);
  }
  limited = false;
  assert.equal((await delegate({ project:'plain', visual:true })).model, 'gpt-6.2-sol');
  assert.equal((await delegate({ project:'plain' })).model, 'gpt-6.2-sol');
  assert.equal((await delegate({ project:'plain', agent:'codex', model:'gpt-6.3-astra' })).model, 'gpt-6.3-astra');
  assert.equal((await delegate({ visual:true })).model, 'gpt-6.3-astra');
});

test('automatic delegation reaches the selected worker CLI with task-appropriate defaults', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-route-'));
  const state = { onboarding:{ step:'done' }, contexts:{}, jobs:{}, history:{} };
  const installed = new Set(['codex','claude','agy']);
  const registry = createAgentRegistry({ CODEX_BIN: '/bin/true' });
  const ids = { getExact:id => registry.getExact(id), list:() => [...installed].map(id => ({ id, resolvedBin:'/bin/true' })) };
  const ctx = { chatId:42, threadId:0, models:{}, efforts:{}, convId:'ordinary-chat' };
  const launches = [];
  const at = Date.UTC(2026, 11, 20, 12);
  let claudeLimited = false;
  const api = connectOrchestra({ state, dir, owner:42, registry:ids, now:() => at, save() {}, getCtx:() => ctx,
    getProjectDir:() => dir, listProjects:() => ['demo'], activeJobs:new Map(),
    providerLimited:(id) => id === 'claude' && claudeLimited,
    enqueueTask(context, data) {
      const task = { ...data, agentId:data.agentIdOverride };
      const agent = ids.getExact(task.agentId);
      const pick = api.launch(task, agent, context);
      launches.push({ agent:agent.id, ...pick, args:agent.buildArgs({ prompt:task.prompt, convId:task.explicitConvId, ...pick }) });
      return { queued:false };
    },
  });
  t.after(() => { api.close(); fs.rmSync(dir, { recursive:true, force:true }); });
  api.configure({ chatId:42, threadId:0, agent:'agy' });
  const route = { generation:state.orchestra.generation, leader:true };
  const delegate = (extra = {}) => api.tool(route, { action:'delegate', project:'demo', text:'Implement screenshot uploads in the UI', ...extra });
  assert.equal((await delegate()).executor, 'codex');
  assert.equal(launches.at(-1).model, 'gpt-6.2-sol');
  assert.equal(launches.at(-1).effort, 'high');
  assert.ok(launches.at(-1).args.includes('gpt-6.2-sol'));
  assert.ok(launches.at(-1).args.includes('model_reasoning_effort="high"'));
  assert.equal((await delegate({ agent:'auto', visual:true, text:'Compare the screenshots' })).executor, 'codex');
  assert.ok(launches.at(-1).args.includes('gpt-6.3-astra'));
  assert.equal(launches.at(-1).effort, undefined);

  const codex = ids.getExact('codex');
  const acc = {};
  codex.parseLine(JSON.stringify({ type:'turn.failed', error:{ message:"You've hit your 5-hour usage limit" } }), acc);
  const hold = detectLimit({ exitCode:1, status:acc.status, stderr:acc.cliError, now:at });
  assert.ok(hold?.until > at);
  recordQuotaHold(state, 'codex', hold.until, at);
  assert.equal((await delegate()).executor, 'claude');
  claudeLimited = true;
  assert.equal((await delegate()).executor, 'agy');
  await delegate({ agent:'codex', model:'chosen-model', effort:'medium', visual:true });
  assert.equal(launches.at(-1).agent, 'codex', 'an explicit selection does not overflow');
  assert.ok(launches.at(-1).args.includes('chosen-model'));
  assert.ok(launches.at(-1).args.includes('model_reasoning_effort="medium"'));
  await assert.rejects(delegate({ effort:'medium' }), /explicit agent/);
  const before = launches.length;
  await assert.rejects(delegate({ text:'Deploy the branch to production' }), /approval/i);
  recordQuotaHold(state, 'agy', hold.until, at);
  await assert.rejects(delegate(), /not started/);
  assert.equal(launches.length, before);

  delete ctx.convId;
  assert.deepEqual(api.launch({ agentId:'codex' }, codex, ctx), { model:'gpt-6.2-sol', effort:'high' });
  ctx.models.codex = 'chosen-model'; ctx.efforts.codex = 'low';
  assert.deepEqual(api.launch({ agentId:'codex' }, codex, ctx), { model:'chosen-model', effort:'low' });
  assert.deepEqual(api.launch({ agentId:'codex' }, codex, { convId:'resume' }), { model:undefined, effort:undefined });
  const proxy = createAgentRegistry({ CODEX_CLAUDE_PROXY_URL:'http://localhost:9000' }).getExact('codex');
  const proxyArgs = proxy.buildArgs({ prompt:'review' });
  assert.equal(proxyArgs[proxyArgs.indexOf('--model') + 1], 'gpt-6.2-sol');
  assert.equal(proxyArgs[proxyArgs.indexOf('--effort') + 1], 'high');
});

test('peer scope, loop guards, stale routes and meeting moderation', async () => {
  const state={currentProject:'control',onboarding:{step:'done'}};
  const tasks=[];
  const bus=createOrchestra({state, save(){}, projects:()=>['a','b'], agents:()=>['agy'], sessions:()=>['a','b'].map(id=>({id,project:id,agent:'agy'})), submit:(d,text,meta)=>tasks.push({prompt:text,orchestra:{...meta,target:d.id}}), scheduler:{observe(){},list:()=>[]},memory:{finish(){}}});
  bus.configure({chatId:1,threadId:0,agent:'agy'});
  const route={generation:state.orchestra.generation,projectKey:'a',convId:'a'};
  const request={action:'send',target:'b',text:'question'};
  state.orchestra.peers='project';
  await assert.rejects(bus.tool(route,request));
  state.orchestra.peers='all';
  await assert.rejects(bus.tool({...route,chain:['b']},request));
  await bus.talk({targets:['a','b'],text:'test'});
  await bus.finish(tasks[0],'a','one',true);
  await bus.finish(tasks[1],'b','two',true);
  assert.equal(tasks.length,3);
  assert.match(tasks[2].prompt,/one.*two/);
  bus.disable();
  await assert.rejects(bus.tool(route,request));
});
