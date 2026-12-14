import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import net from 'node:net';
import { once } from 'node:events';
import { createScheduler } from '../src/orchestra/orchestra-scheduler.mjs';
import { createOrchestra } from '../src/orchestra/orchestra.mjs';
import { safeReason } from '../src/orchestra/orchestra-approvals.mjs';
import { createJarvis } from '../src/voice/jarvis.mjs';
import { createVoiceBrain, voiceStyle, DEFAULT_MODEL, voiceConfig, actionReply } from '../src/voice/voice-brain.mjs';
import { createVoiceDialog } from '../src/voice/voice-dialog.mjs';

const tmp = t => { const dir = mkdtempSync(join(tmpdir(), 'voice-live-')); t.after(() => rmSync(dir, {recursive:true, force:true})); return dir; };

function orchestra(t) {
  const state = {onboarding:{step:'done'}};
  const tasks = [];
  const bus = createOrchestra({state, owner:1, save(){}, projects:()=>['demo'], agents:()=>['agy'],
    sessions:()=>[{id:'w1',agent:'agy',project:'demo',running:true}],
    memory:{context:()=>'Mandatory recall ... Lesson: ...',finish(){},tool:()=>({items:['goal: fast voice']})}, scheduler:createScheduler(tmp(t)),
    notifyApproval:async()=>({message_id:5}),
    submit:(dest,text,meta)=>{ tasks.push({text,meta}); return {taskId:tasks.length}; }});
  bus.configure({chatId:1,threadId:0,agent:'agy'});
  return {bus,tasks,s:state.orchestra};
}

test('hourly budget limits background chains only, never owner approvals or direct voice turns', async t => {
  const {bus,tasks,s} = orchestra(t);
  s.spend = Array(40).fill(Date.now());
  const lead = bus.leader();
  assert.throws(() => bus.dispatch(lead,'background',{automatic:true,from:'w1'}), /40\/hour/);
  bus.dispatch({project:'demo',agent:'agy',id:null},'ok',{automatic:true,ownerApproval:{id:'x'}});
  bus.dispatch(lead,'Siri',{automatic:true,shortcutId:'t',voice:true});
  bus.dispatch(lead,'call',{automatic:true,voice:true,voiceScope:'scope'});
  bus.dispatch({project:'demo',agent:'agy',id:null},'direct',{automatic:true,ownerDirected:true});
  assert.equal(tasks.length,4);
  assert.equal(s.spend.length,40, 'owner turns must not consume the budget');
  s.spend = [];
  bus.dispatch(lead,'background',{automatic:true,voice:true,noForward:true});
  assert.equal(s.spend.length,1, 'a meeting summary or worker chain still counts');
});

test('voice context is a short fresh window with memory, sessions, recent lines and the orchestra call', t => {
  const {bus} = orchestra(t);
  const recent = Array.from({length:12},(_,i)=>({role:i%2?'assistant':'user',text:`line ${i} token=SECRET123`}));
  const ctx = bus.voiceContext('what is in progress', 'node call.mjs', recent);
  assert.doesNotMatch(ctx,/Lesson|MEMORY\s*\{|reflection/i);
  assert.match(ctx,/line 11/);
  assert.doesNotMatch(ctx,/line 3\b/);
  assert.doesNotMatch(ctx,/SECRET123/);
  assert.match(ctx,/orchestra-call\.mjs/);
  assert.doesNotMatch(ctx,/echo |\| node/);
  assert.match(ctx,/goal: fast voice/);
  assert.match(ctx,/delegate/);
  assert.match(ctx,/"project":"demo"/);
});

test('safeReason hides credentials and control characters', () => {
  assert.equal(safeReason(new Error('fail token=abc\u0000 Bearer xyz')), 'fail [hidden] [hidden]');
  assert.equal(safeReason(null), 'Unknown error');
  assert.ok(safeReason('x'.repeat(500)).length <= 200);
});

function fakeLaunch(lines, {exitOnly = false, captured = []} = {}) {
  return (bin, args, options) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.exitCode = null;
    child.pid = 0;
    child.kill = () => {};
    captured.push({bin, args, options});
    setImmediate(() => {
      if (!exitOnly) for (const l of lines) child.stdout.write(JSON.stringify(l) + '\n');
      child.exitCode = 0;
      child.stdout.end();
    });
    return child;
  };
}

const codexReply = text => [{type:'item.completed',item:{type:'agent_message',text}},{type:'turn.completed'}];

test('provider adapters receive no broker credentials or shell access',async()=>{
  for (const [agent,lines] of [
    ['codex',codexReply('Done.')],
    ['agy',[{event:'result',result:{status:'SUCCESS',response:'Done.'}}]],
    ['claude',[{type:'result',subtype:'success',result:'Done.'}]],
  ]) {
    const captured=[];
    const brain=createVoiceBrain({agent,bin:'mock',env:{PATH:'/bin',AGY_FILE_TOKEN:'test',AGY_FILE_SOCKET:'/fake'},
      register:()=>assert.fail('no broker needed'),launch:fakeLaunch(lines,{captured})});
    assert.equal((await brain.ask({prompt:'test',route:{}})).text,'Done.');
    const {args,options}=captured[0];
    assert.equal(options.env.AGY_FILE_TOKEN,undefined);
    assert.equal(options.env.AGY_FILE_SOCKET,undefined);
    assert.ok(!args.includes('Bash') && !args.includes('--dangerously-skip-permissions'));
    if(agent==='codex') assert.ok(args.includes('shell_tool') && args.includes('read-only') && args.includes('--ignore-user-config'));
    if(agent==='agy') assert.deepEqual(JSON.parse(args[args.indexOf('--settings')+1]).permissions.deny,['*']);
    if(agent==='claude') assert.equal(args[args.indexOf('--tools')+1],'');
  }
});

test('fast brain cleans the complete answer before its 220-character budget',async()=>{
  const raw='🎤 '+ 'request? '.repeat(50)+'\n**Done.**\n```js\nprivate()\n```\nLesson: not for speech';
  const brain=createVoiceBrain({bin:'mock',agent:'codex',launch:fakeLaunch(codexReply(raw))});
  assert.equal((await brain.ask({prompt:'test',route:{}})).text,'Done.');
});

test('no tool execution on malformed, unauthorized or timed-out model turns',async()=>{
  const mk=lines=>createVoiceBrain({bin:'mock',launch:fakeLaunch(lines),register:()=>assert.fail('unexpected call')});
  for(const lines of [[],[{type:'turn.failed'}],codexReply('{bad'),codexReply('{"action":"shell"}'),
    codexReply('{"action":"delegate","agent":"claude"}'),[{type:'item.started',item:{type:'command_execution'}}]]) {
    await assert.rejects(mk(lines).ask({prompt:'p',route:{}}),e=>!e.usedTools);
  }
  const slow=createVoiceBrain({bin:'mock',timeoutMs:20,launch:()=>{const c=new EventEmitter();c.stdout=new PassThrough();c.exitCode=null;c.pid=0;c.kill=()=>{};return c;}});
  await assert.rejects(slow.ask({prompt:'p',route:{}}), /in time/);
});

test('three scenarios through the real broker and Unix socket with simulated model output',async t=>{
  const socket=join(tmp(t),'agent.sock');
  const {bus,s,tasks}=orchestra(t);
  const routes=new Map();
  const server=net.createServer({allowHalfOpen:true},conn=>{
    let raw='';conn.on('data',d=>raw+=d);
    conn.on('end',async()=>{
      const {token,orchestra:args}=JSON.parse(raw);
      try {const result=await bus.tool(routes.get(token),args);conn.end(JSON.stringify({ok:true,result}));}
      catch {conn.end(JSON.stringify({ok:false,error:'denied'}));}
    });
  });
  server.listen(socket);await once(server,'listening');t.after(()=>server.close());
  const launch=async(prompt,action)=>{
    const brain=createVoiceBrain({bin:'mock',socket,callScript:resolve('scripts/orchestra-call.mjs'),
      launch:fakeLaunch(codexReply(JSON.stringify(action))),register:(k,v)=>routes.set(k,v),unregister:k=>routes.delete(k)});
    const result=await brain.ask({prompt,route:{generation:s.generation,leader:true,automatic:true,shortcutId:'id',shortcutText:prompt}});
    assert.equal(routes.size,0);
    t.diagnostic(`${prompt}: ${result.text} (${result.ms} ms, mock model)`);
    return result.text;
  };
  const start=performance.now();
  const answer=bus.quickReply('Response speed check');
  t.diagnostic(`Response speed check: ${answer} (${(performance.now()-start).toFixed(2)} ms, local)`);
  assert.ok(answer?.trim() && answer.length<=220);
  assert.match(await launch('Check what is in the logs',{action:'send',target:'w1',text:'Check the logs'}),/check the logs.*Telegram/);
  assert.equal(tasks[0].meta.replyTo,'orchestrator');
  assert.match(await launch('Ship demo',{action:'delegate',project:'demo',agent:'agy',text:'Ship demo',approval:'Publish demo'}),/Confirm.*button.*Telegram/);
  assert.equal(tasks.length,1);
  assert.equal(bus.approvals.pending().length,1);
});

test('a fast voice route cannot send work to a Claude target or choose Claude through agy',async t=>{
  const {bus,s,tasks}=orchestra(t);
  const route={leader:true,automatic:true,shortcutId:'test',fastVoice:true,generation:s.generation};
  await assert.rejects(bus.tool(route,{action:'delegate',agent:'agy',project:'demo',model:'claude-opus-5-5',text:'review'}));
  await assert.rejects(bus.tool({...route,voiceWorkers:['codex']},{action:'send',target:'w1',text:'review'}));
  assert.equal(tasks.length,0);
});

test('voice dialog keeps a short cleaned window and mirrors quietly to the orchestrator topic', async t => {
  const dir = tmp(t);
  mkdirSync(join(dir,'logs'));
  writeFileSync(join(dir,'logs','L.jsonl'), [
    {role:'user',text:'text from the topic',ts:new Date(1000).toISOString()},
    {role:'user',text:'↪ worker',ts:new Date(1001).toISOString()},
    {role:'assistant',text:'answer in the topic',ts:new Date(1002).toISOString()}].map(x=>JSON.stringify(x)).join('\n')+'\n');
  const state = {orchestra:{enabled:true,chatId:-5,threadId:7,convId:'L'}};
  const sent = [];
  let clock = 2000;
  const dialog = createVoiceDialog({state, dataDir:dir, save(){}, now:()=>clock++, send:async (...a)=>{sent.push(a);}});
  await dialog.record('<b>hello</b> token=abc', 'Answer & result');
  assert.deepEqual(sent[0].slice(0,3),[-5,7,'🎤 <i>&lt;b&gt;hello&lt;/b&gt; [hidden]</i>\n🤖 Answer &amp; result']);
  assert.equal(sent[0][3].disable_notification,true);
  assert.equal(sent[0][3].parse_mode,'HTML');
  const recent = dialog.recent();
  assert.deepEqual(recent.map(r=>r.text),['text from the topic','answer in the topic','<b>hello</b> [hidden]','Answer & result']);
  const voiceId='a'.repeat(32);
  await dialog.record(`FISH_VOICE_ID=${voiceId}`, 'gsk_fake_credential');
  for (const data of [sent,state.orchestra.voiceLog,dialog.recent()]) {
    assert.ok(!JSON.stringify(data).includes(voiceId));
    assert.ok(!JSON.stringify(data).includes('gsk_fake_credential'));
  }
  for (let i=0;i<20;i++) await dialog.record(`q${i}`,`a${i}`);
  assert.equal(state.orchestra.voiceLog.length,16);
  assert.equal(dialog.recent().length,8);
  // A failing Telegram call is logged, never thrown into the voice reply.
  const logs = [];
  const broken = createVoiceDialog({state, dataDir:dir, save(){}, log:e=>logs.push(e), send:async()=>{throw new Error(`429 ${voiceId}`);}});
  await broken.record('a','b');
  assert.deepEqual(logs[0],{event:'voice.mirror.error',error:'429 [hidden]'});
});

async function jarvisSetup(t, overrides) {
  const dir = tmp(t), sent = [], jobs = [], stats = [], mirrored = [];
  const config = {dir, owner:1, url:'https://example.invalid/', send:(...a)=>sent.push(a), log:e=>stats.push(e),
    onExchange:(q,a)=>mirrored.push([q,a]),
    orchestra:{enabled:()=>true, leader:()=>({id:'orchestrator'}), dispatch:(dest,text,meta)=>{
      jobs.push(meta); setImmediate(()=>jarvis.complete(meta.shortcutId,'Leader answer',true)); }},
    ...overrides};
  const jarvis = createJarvis(config);
  await jarvis.command({chat:{type:'private',id:1},from:{id:1}},'');
  const auth = sent.at(-1)[2].match(/Bearer [\w-]{43}/)[0];
  return {jarvis, auth, jobs, stats, mirrored};
}

test('direct Siri uses full leader recall and only active or recent sessions', t => {
  const now=Date.now();
  const state={onboarding:{step:'done'}};
  const bus=createOrchestra({state, now:()=>now, save(){}, agents:()=>['agy'],
    sessions:()=>[
      ...Array.from({length:20},(_,i)=>({id:`obsolete-${i}`,project:'demo',updatedAt:now-86400001})),
      {id:'recent',project:'demo',updatedAt:now-100}, {id:'working',project:'demo',running:true},
      {id:'queued',project:'demo',queued:1}],
    memory:{context:opts=>opts.compact?'short':'full recall',tool:()=>({items:['goal']})}});
  bus.configure({chatId:1,threadId:0,agent:'agy'});
  const prompt=bus.context({agentId:'agy',orchestra:{leader:true,voice:true,shortcutId:'s'}},'How is demo?');
  assert.doesNotMatch(prompt,/obsolete-/);
  for(const term of ['full recall','working','queued','recent','goal','informal','1–2','approval','orchestra_']) assert.ok(prompt.includes(term),term);
});

test('direct Siri mirrors once, suppresses duplicate requests and omits spoken approval codes', async t => {
  const {jarvis,auth,jobs,stats,mirrored}=await jarvisSetup(t,{});
  const ask=text=>jarvis.ask(auth,{text},false);
  await ask('What is new?');
  await ask('what is new');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(stats[0].brain,'leader');
  assert.equal(jobs.length,1);
  assert.deepEqual(mirrored,[['What is new?','Leader answer']]);
  const codes=await jarvisSetup(t,{orchestra:{enabled:()=>true,approvals:{handleVoice:()=> 'Code accepted.'}}});
  await codes.jarvis.ask(codes.auth,{text:'code 1234'},false);
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(codes.mirrored,[]);
});

test('Siri uses the fast brain, measures llmMs, mirrors the exchange and skips the leader', async t => {
  const calls = [];
  const {jarvis,auth,jobs,stats,mirrored} = await jarvisSetup(t,{brain:async req=>{calls.push(req); return {text:'Quick answer\nMEMORY {"x":1}',usedTools:false};}});
  const answer = await jarvis.ask(auth,{text:' What is new? '},false);
  assert.equal(answer.reply,'Quick answer');
  assert.equal(jobs.length,0);
  assert.equal(calls[0].text,'What is new?');
  assert.ok(calls[0].shortcutId && calls[0].scope && calls[0].callId);
  assert.equal(stats[0].brain,'fast');
  await new Promise(r=>setImmediate(r));
  assert.deepEqual(mirrored,[['What is new?','Quick answer']]);
  // Deduped retries are not mirrored again.
  await jarvis.ask(auth,{text:'what is new'},false);
  await new Promise(r=>setImmediate(r));
  assert.equal(mirrored.length,1);
});

test('fast brain failure falls back to the leader only when no tool ran', async t => {
  const a = await jarvisSetup(t,{brain:async()=>{throw Object.assign(new Error('down'),{usedTools:false});}});
  assert.equal((await a.jarvis.ask(a.auth,{text:'one'},false)).reply,'Leader answer');
  assert.equal(a.jobs.length,1);
  assert.equal(a.jobs[0].shortcutId !== undefined,true);
  assert.equal(a.stats[0].brain,'fallback');
  const b = await jarvisSetup(t,{brain:async()=>{throw Object.assign(new Error('partial'),{usedTools:true});}});
  assert.match((await b.jarvis.ask(b.auth,{text:'two'},false)).reply,/The command was handed over/);
  assert.equal(b.jobs.length,0);
});

test('a slow or failing mirror never delays or breaks the voice reply', async t => {
  let release;
  const {jarvis,auth} = await jarvisSetup(t,{brain:async()=>({text:'ok'}),
    onExchange:()=>new Promise(r=>{release=r;}), tts:{speak:async()=>Buffer.from('ID3mp3')}});
  const bytes = await jarvis.ask(auth,{text:'sound'},true);
  assert.equal(bytes.toString(),'ID3mp3');
  release();
  const boom = await jarvisSetup(t,{brain:async()=>({text:'ok'}),onExchange:()=>{throw new Error('tg');}});
  assert.equal((await boom.jarvis.ask(boom.auth,{text:'more'},false)).reply,'ok');
});

test('fast voice uses explicit provider settings, concise informal style and no implicit Claude',()=>{
  assert.equal(DEFAULT_MODEL,'gpt-6.2-sol');
  assert.equal(voiceConfig().agent,'codex');
  assert.equal(voiceConfig({VOICE_FAST_AGENT:'agy'}).model,'gemini-4-hydrogen-low');
  assert.equal(voiceConfig({VOICE_FAST_AGENT:'agy',VOICE_FAST_MODEL:'gemini-4-carbon-low',VOICE_FAST_EFFORT:'medium'}).effort,'medium');
  assert.throws(()=>voiceConfig({VOICE_FAST_AGENT:'unknown'}));
  assert.throws(()=>voiceConfig({VOICE_FAST_MODEL:'sonnet'}));
  assert.throws(()=>voiceConfig({VOICE_FAST_EFFORT:'unknown'}));
  for (const term of ['informally','220 characters','orchestra-call.mjs','without tools','approval','reply:true']) assert.ok(voiceStyle().includes(term));
});

test('voice.shortcut logs the audio source: fish, piper, silence or error', async t => {
  const providers = [];
  const make = speak => jarvisSetup(t,{brain:async()=>({text:'answer'}),log:e=>providers.push(e.ttsProvider),tts:{speak}});
  const a = await make(async (text,voice,info)=>{ info.provider='fish'; return Buffer.from('ID3'); });
  await a.jarvis.ask(a.auth,{text:'one'},true);
  await a.jarvis.ask(a.auth,{text:'one'},true);
  const b = await make(async (text,voice,info)=>{ info.provider='piper'; return Buffer.from('ID3'); });
  await b.jarvis.ask(b.auth,{text:'two'},true);
  const c = await make(async()=>{ throw new Error('tts'); });
  await assert.rejects(c.jarvis.ask(c.auth,{text:'three'},true));
  assert.deepEqual(providers,['fish','silence','piper','error']);
  const d = await make(async()=>Buffer.from('x'));
  await d.jarvis.ask(d.auth,{text:'json'},false);
  assert.equal(providers.at(-1),null);
});


test('Orbit voice is concise, non-bureaucratic and honest about queued or missing delivery',t=>{
  const {bus}=orchestra(t);
  assert.match(voiceStyle(),/Orbit voice assistant/);
  assert.match(voiceStyle(),/1–2 short sentences/);
  const send={action:'send',text:'Check the logs'};
  const pending=actionReply(send,{status:'pending'});
  const queued=actionReply(send,{queued:true});
  const missing=actionReply(send,{status:'pending',warning:'failed'});
  assert.match(queued,/queued/);
  assert.doesNotMatch(queued,/already in progress/);
  assert.match(missing,/did not arrive/);
  for(const text of [bus.quickReply('Response speed check'),actionReply(send,{}),pending,queued,missing,
    actionReply({action:'schedule'},{}),actionReply({action:'publish_post'},{status:'preview'})]) {
    assert.ok(text.length<=220 && (text.match(/[.!?]+/g)||[]).length<=2,text);
    assert.doesNotMatch(text,/approval request created|handed the task to the agent|lesson:/i);
  }
});
