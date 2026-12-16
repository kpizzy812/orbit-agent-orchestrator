import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { createOrchestra } from '../src/orchestra/orchestra.mjs';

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
  const missingTree = {...stale('demo'), workdir:path.join(home,'removed-worktree')};
  fs.writeFileSync(stateFile, JSON.stringify({currentProject:'control',onboarding:{step:'done'},
    jobs:{stale:{active:stale('removed'), queued:[stale('_root'),missingTree]}}}));
  const cli = path.join(home,'cli.mjs');
  fs.writeFileSync(cli, `#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
const prompt = process.argv[process.argv.indexOf('-p')+1];
import fs from 'node:fs';
fs.appendFileSync(process.env.HOME+'/runs',process.cwd()+'\\n');
const id = process.cwd() === process.env.PROJECTS_DIR+'/control' ? 'brain' : 'executor';
console.log(JSON.stringify({event:'init', conversation_id:id}));
let response = 'unexpected';
if (id === 'executor') response = prompt.includes('My goal') ? 'executor reply' : 'no memory';
else if (prompt.endsWith('delegate now')) {
  execFileSync(process.execPath, [${JSON.stringify(path.resolve('scripts/orchestra-call.mjs'))}], {input:JSON.stringify({action:'delegate',project:'demo',agent:'agy',text:'check my goal'})});
  response = 'accepted';
} else if (process.argv.includes('brain') && prompt.includes('executor reply')) response = 'final answer';
console.log(JSON.stringify({event:'result',result:{response,conversation_id:id}}));
`,{mode:0o700});
  const child = spawn(process.execPath,[path.resolve('src/bot/bot.mjs')],{cwd:home,env:{ HOME:home, PATH:process.env.PATH, OWNER_ID:'123', AGY_BIN:cli, DEFAULT_AGENT:'agy', PROJECTS_DIR:projects, AGY_WORKER_MODE:'1' },stdio:['ignore','ignore','pipe','ipc']});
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
  assert.equal(state.conversations['demo:agy'],undefined);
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
