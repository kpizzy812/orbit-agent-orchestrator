import { seatable } from '../src/orchestra/leader-account.mjs';
import { openPrivacy } from '../src/private/privacy.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { continueQuota, recordQuotaPause, CONTINUE_PROMPT } from '../src/bot/quota-pause.mjs';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { join, posix } from 'node:path';
import { connectOrchestra } from '../src/orchestra/orchestra-bot.mjs';
import { approvalProvider, createChatActions } from '../src/miniapp/chat-actions.mjs';
import { placeVoiceTask, ownerTurn } from '../src/voice/voice-queue.mjs';
import { voiceTarget } from '../src/voice/voice-turn.mjs';

const owner = 42, forum = -100123, leadKey = 'orchestra:leader';
function setup(t, voiceButton, initialState, now, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-topics-'));
  const state = initialState || { onboarding:{ step:'done' }, contexts:{}, jobs:{}, history:{} };
  const sent = [], tasks = [], stopped = [], activeJobs = new Map();
  const dm = { chatId:owner, threadId:0, projectKey:'app', agentId:'a', convId:'main' };
  const general = { ...dm, chatId:forum };
  let seq = 10;
  function topic(threadId, fields = {}) {
    const c = { ...general, threadId, isTopic:true, convId:null, ...fields };
    state.contexts[`${c.chatId}:${threadId}`] = c;
    return c;
  }
  function getCtx(chatId, threadId) {
    if (!threadId) return chatId === owner ? dm : general;
    const raw = state.contexts[`${chatId}:${threadId}`];
    assert.ok(raw && !raw.closed, 'must not recreate missing/closed contexts');
    return { ...raw, raw };
  }
  const hooks = {
    tgSend: async (chatId,threadId,text,extra) => { sent.push({ chatId,threadId,text,...extra }); },
    createProjectTopic: async (chatId, projectKey, title, opts) => topic(++seq, { chatId, projectKey, title, agentId:opts.agentId }),
  };
  const api = connectOrchestra({ state, dir, owner, voiceButton, now, notifyVoice:text=>hooks.radio?.(text), deliverChallenge:(source,text)=>hooks.challenge?.(source,text), editApproval:(...args)=>hooks.edit?.(...args), save() {}, getCtx,
    getJobKey:c => `topic:${c.chatId}:${c.threadId}`, getProjectDir:p => `/projects/${p}`,
    registry:{ list:() => ['a','b','vast','missing'].map(id => ({ id, resolvedBin:id !== 'missing' })) },
    trusted:false, listProjects:() => ['app','lib'], activeJobs,
    enqueueTask(ctx, data) {
      const task = { ...data, id:++seq, chatId:ctx.chatId, threadId:ctx.threadId,
        projectKey:data.projectKeyOverride, agentId:data.agentIdOverride, jobKey:data.jobKeyOverride, workdir:data.workdirOverride };
      api.approvals.bind(task);
      tasks.push(task);
      return { queued:Boolean(state.jobs[task.jobKey]?.active) };
    },
    stopJob(key, clear) { stopped.push([key,clear]); return true; },
    createProjectTopic:(...args) => hooks.createProjectTopic(...args),
    topicDeepLink:(chat,id) => `https://t.me/c/${String(chat).slice(4)}/${id}`,
    tgSend:(...args) => hooks.tgSend(...args),
    ...extra,
  });
  t.after(() => { api.close(); rmSync(dir, { recursive:true, force:true }); });
  const cmd = (arg, ctx = general, name = '/orchestrator') => api.command(ctx, name, arg, ctx.chatId !== owner);
  const tool = args => api.tool({ generation:state.orchestra.generation, leader:true }, args);
  return { api, cmd, tool, dm, general, state, s:state.orchestra, topic, sent, tasks, stopped, activeJobs, hooks };
}

test('client leader preparation and delegated replies stay in the originating project', async t => {
  const { api, cmd, state, s, tasks } = setup(t, undefined, undefined, undefined, {client:true});
  await cmd('on');
  const ctx = state.contexts[`${forum}:${s.threadId}`];
  const data = api.prepare(ctx, {prompt:'hello'});
  assert.equal(data.projectKeyOverride, 'app');
  assert.equal(data.workdirOverride, '/projects/app');
  api.initLeader(data.orchestra, 'L');
  await api.tool({...data.orchestra, projectKey:'app'}, {action:'delegate', project:'lib', agent:'a', text:'check'});
  assert.equal(tasks[0].projectKey, 'lib');
  ctx.projectKey = 'lib';
  const reply = api.prepare(ctx, {explicitConvId:'L', projectKeyOverride:'app'});
  assert.equal(reply.workdirOverride, '/projects/app');
  await api.finish(tasks[0], 'W', 'done', true);
  assert.equal(tasks[1].workdir, '/projects/app');
  assert.equal(tasks[1].explicitConvId, 'L');
});

test('forum leader: plain input and replies use leader queue, parallel and worker replies do not', async t => {
  const { api, cmd, state, s, tasks, sent, dm } = setup(t);
  await cmd('on');
  const ctx = state.contexts[`${forum}:${s.threadId}`];
  assert.match(sent.at(-1).text, /t.me\/c\/123\/11/);
  const data = api.prepare(ctx, { prompt:'hello' });
  assert.equal(data.jobKeyOverride, leadKey);
  assert.equal(data.projectKeyOverride, '_root');
  assert.equal(data.preserveMainConv, true);
  const parallel = { jobKeyOverride:'par:1', explicitConvId:null, parallelInTopic:true };
  assert.equal(api.prepare(ctx, parallel), parallel);
  assert.equal(api.prepare(ctx, { jobKeyOverride:leadKey }).orchestra.leader, true);
  api.initLeader(data.orchestra, 'L');
  const other = { jobKeyOverride:'sess:worker', explicitConvId:'worker' };
  assert.equal(api.prepare(ctx, other), other);
  assert.equal(api.prepare(ctx, { jobKeyOverride:'sess:L', explicitConvId:'L' }).jobKeyOverride, leadKey);
  await cmd('off', dm, '/o');
  assert.equal(tasks[0].prompt, 'off');
  assert.equal(tasks[0].threadId, ctx.threadId);
  assert.equal(tasks[0].explicitConvId, 'L');
  assert.ok(api.enabled());
});

test('DM: only /o and explicit leader replies use leader; off invalidates late replies', async t => {
  const { cmd, api, dm, tasks, s, stopped } = setup(t);
  await cmd('on', dm);
  await cmd('', dm, '/o');
  assert.equal(tasks.length, 0);
  await cmd('hello', dm, '/o');
  api.initLeader(tasks[0].orchestra, 'L');
  assert.equal(api.prepare(dm, {}).orchestra, undefined);
  const reply = { jobKeyOverride:'sess:42:0:L', explicitConvId:'L', parallelInTopic:true };
  assert.equal(api.prepare(dm, reply).jobKeyOverride, leadKey);
  await cmd('peers all', dm);
  await cmd('off', dm);
  assert.deepEqual(stopped, [[leadKey,true]]);
  assert.equal(s.peers, 'off');
  assert.throws(() => api.prepare(dm, reply), /no longer active/);
  api.initLeader(tasks[0].orchestra, 'late');
  assert.notEqual(s.convId, 'late');
});

test('agent and peers are validated; on is idempotent and preserves the selected leader', async t => {
  const { cmd, api, s, stopped, state } = setup(t);
  await cmd('on');
  const generation = s.generation;
  api.initLeader({ generation, leader:true }, 'L');
  await cmd('agent vast'); await cmd('agent missing'); await cmd('peers all extra');
  assert.equal(s.peers, 'off'); assert.equal(s.generation, generation);
  await cmd('peers   project'); await cmd('agent b');
  assert.equal(s.convId, null); assert.notEqual(s.generation, generation);
  const next = s.generation;
  await cmd('on'); await cmd('agent b');
  assert.equal(s.generation, next); assert.equal(s.agent, 'b'); assert.equal(s.peers, 'project');
  assert.equal(Object.keys(state.contexts).length, 1);
  assert.deepEqual(stopped, [[leadKey,false]]);
});

test('closed, deleted and remotely missing leader topics recover on on, never via getCtx', async t => {
  const { cmd, api, state, s, sent, tasks, hooks } = setup(t);
  await cmd('on');
  const first = state.contexts[`${forum}:${s.threadId}`];
  first.closed = true;
  await cmd('hello', undefined, '/o');
  assert.match(sent.at(-1).text, /closed/);
  assert.throws(() => api.prepare(first, {}), /closed/);
  await cmd('on');
  assert.notEqual(s.threadId, first.threadId);
  delete state.contexts[`${forum}:${s.threadId}`];
  await cmd('hello', undefined, '/o');
  assert.match(sent.at(-1).text, /was deleted/);
  assert.equal(tasks.length, 0);
  await cmd('on');
  const old = s.threadId;
  const send = hooks.tgSend;
  hooks.tgSend = async (...args) => {
    if (args[1] === old) throw Error('Bad Request: message thread not found');
    return send(...args);
  };
  await cmd('on');
  assert.notEqual(s.threadId, old);
  assert.ok(state.contexts[`${forum}:${old}`].closed);
});

test('topics and status show scoped open topics, links and queues without prompts', async t => {
  const { cmd, s, topic, state, sent, dm } = setup(t);
  await cmd('status', dm); assert.match(sent.at(-1).text, /is off/);
  await cmd('on');
  topic(20, { title:'Frontend' }); topic(21, { title:'Hidden', closed:true }); topic(22, { title:'Foreign', chatId:-100456 });
  const task = { chatId:forum, threadId:s.threadId, prompt:'private' };
  state.jobs[leadKey] = { active:task, queued:[{ ...task }] };
  await cmd('topics', dm);
  assert.match(sent.at(-1).text, /Frontend.*\nhttps:\/\/t.me\/c\/123\/20/);
  assert.doesNotMatch(sent.at(-1).text, /Foreign|Hidden|private/);
  assert.match(sent.at(-1).text, /queue: 1/);
  await cmd('status'); assert.match(sent.at(-1).text, /working.*queue: 1.*peers: off/);
  await cmd('topics', { ...dm, chatId:-100456 }); assert.doesNotMatch(sent.at(-1).text, /Frontend/);
});

test('jobs override history, DM work stays in DM, inaccessible sessions cannot be stopped', async t => {
  const { cmd, tool, state, tasks, topic, dm, stopped } = setup(t);
  await cmd('on');
  state.history['app:a'] = ['closed','gone','foreign','live','idle'].map(id => ({ id }));
  topic(20, { convId:'closed', closed:true }); topic(21, { convId:'idle', workdir:'/tree' });
  for (const [id, chatId, threadId] of [['foreign',-100444,0],['gone',forum,99],['live',owner,0]]) {
    state.jobs[id] = { active:{ ...dm, id, explicitConvId:id, chatId, threadId, workdir:`/${id}` } };
  }
  assert.deepEqual((await tool({ action:'sessions' })).sessions.map(x => x.id), ['live','idle']);
  await assert.rejects(tool({ action:'stop', target:'foreign' }));
  assert.equal(stopped.length, 0);
  await tool({ action:'send', target:'live', text:'one' });
  assert.equal(tasks[0].chatId, owner); assert.equal(tasks[0].jobKey, 'live');
  await tool({ action:'send', target:'idle', text:'two' });
  assert.equal(tasks[1].threadId, 21); assert.equal(tasks[1].workdir, '/tree');
});

test('delegated and historical workers use the project topic without replacing its primary session', async t => {
  const {cmd,tool,state,topic,tasks,api,s} = setup(t);
  await cmd('on');
  topic(19,{agentId:'b',isTemp:true});
  const primary = topic(20,{agentId:'a',convId:'main'});
  state.history['app:b'] = [{id:'old'}];
  const sent = await tool({action:'send',target:'old',text:'check',reply:true});
  assert.equal(sent.delivery,'https://t.me/c/123/20');
  assert.equal(tasks[0].threadId,20);
  assert.equal(tasks[0].explicitConvId,'old');
  assert.ok(tasks[0].preserveMainConv);
  await api.finish(tasks[0],'old','done',true);
  assert.equal(tasks[1].threadId,s.threadId);
  assert.ok(tasks[1].prompt.includes(sent.delivery));
  await tool({action:'delegate',project:'app',agent:'b',text:'new'});
  assert.equal(tasks[2].threadId,20);
  assert.equal(tasks[2].agentId,'b');
  assert.equal(tasks[2].explicitConvId,null);
  assert.equal(primary.convId,'main');
  primary.closed = true;
  await tool({action:'delegate',project:'app',agent:'b',text:'new'});
  // No open topic left: a new one is created in the forum, not the private chat.
  assert.equal(tasks[3].chatId,s.chatId);
  assert.ok(tasks[3].threadId > 1 && tasks[3].threadId !== 20);
});

test('all queued replies follow a pending session ID; full queues refuse additional work', async t => {
  const { cmd, tool, api, dm, state, tasks, sent } = setup(t);
  await cmd('on', dm);
  const active = { ...dm, id:7, jobKey:'job', workdir:'/app' };
  state.jobs.job = { active, queued:tasks };
  for (const text of ['first','second']) await tool({ action:'send', target:'new:7', text });
  assert.deepEqual(tasks.map(t => t.jobKey), ['job','job']);
  await api.finish(active, 'real', 'done', true);
  assert.deepEqual(tasks.map(t => t.explicitConvId), ['real','real']);
  state.jobs[leadKey] = { queued:Array(12).fill({}) };
  await cmd('hello', dm, '/o');
  assert.match(sent.at(-1).text, /queue is full/i);
  assert.equal(tasks.length, 2);
});

test('off during topic creation prevents late activation', async t => {
  const { cmd, api, dm, hooks, topic } = setup(t);
  const gate = Promise.withResolvers();
  hooks.createProjectTopic = () => gate.promise;
  const pending = cmd('on');
  await cmd('off', dm);
  gate.resolve(topic(44));
  await pending;
  assert.equal(api.enabled(), false);
});

test('topic inline controls are scoped to chat/thread and require confirmation for stop', async t => {
  const {api,cmd,s,state,dm}=setup(t);
  await cmd('on');
  const ctx=state.contexts[`${forum}:${s.threadId}`];
  const menu=api.menu(ctx);
  const stop=menu.reply_markup.inline_keyboard.flat().find(b=>b.text.includes('Stop'));
  assert.ok(stop.callback_data.startsWith('orch:'));
  const pages=[];
  await api.callback(dm,stop.callback_data,p=>pages.push(p));
  assert.ok(s.enabled);
  await api.callback(ctx,stop.callback_data,p=>pages.push(p));
  assert.ok(s.enabled);
  assert.ok(pages.at(-1).reply_markup.inline_keyboard.length);
  const quick=await api.talk({targets:['orchestrator'],text:'Can you hear me?'});
  assert.equal(quick.event.done,true);
});


test('inline moderation paginates, rejects stale bulk actions, approves, rejects and pins',async t=>{
  const {api,cmd,dm,tool,hooks}=setup(t);
  await cmd('on');
  const suggest = text=>tool({action:'suggest',text});
  for(let i=1;i<=9;i++) await suggest(`lesson <${i}>`);
  let view;
  hooks.tgSend=async (chat,thread,text,opts)=>{view={text,...opts};};
  const button = label=>view.reply_markup.inline_keyboard.flat().find(b=>b.text===label);
  async function click(label) {
    assert.ok(button(label),label);
    await api.callback(dm,button(label).callback_data,p=>{view=p;});
  }
  await cmd('memory curate',dm);
  assert.match(view.text,/&lt;1&gt;/);
  assert.ok(button('To review (9)'));
  assert.ok(!button('✅ #9'));
  await click('Next →');
  await click('❌ #9');
  assert.ok(button('To review (8)'));
  await click('✅ #1');
  await click('Active');
  await click('📌 #1');
  await click('Unpin 📌 #1');
  await click('To review (7)');
  await click('✅ Accept all');
  await suggest('new');
  await click('✅ Yes, accept all');
  assert.match(view.text,/queue changed/i);
  await click('✅ Accept all');
  await click('✅ Yes, accept all');
  assert.match(view.text,/Accepted: 8/);
  assert.ok(button('To review (0)'));
  view=api.menu(dm);
  await click('🧠 Memory');
  assert.ok(button('To review (0)'));
});


const deployRequest = {action:'delegate',project:'app',agent:'a',text:'Deploy <build> only',approval:'Deploy build A'};
const clickData = (view, name) => view.reply_markup.inline_keyboard.flat().find(b=>b.text.includes(name)).callback_data;

test('owner-only approvals survive restart, synchronize menu and card, and dispatch once',async t=>{
  const first=setup(t);
  await first.cmd('on',first.dm);
  let card;
  first.hooks.tgSend=async (_,__,text,extra)=>{card={text,...extra};return {message_id:12};};
  const {id,status}=await first.tool(deployRequest);
  assert.equal(status,'pending');
  assert.equal(first.tasks.length,0);
  assert.match(card.text,/Deploy &lt;build&gt;/);
  const {api,dm,tasks,s,hooks}=setup(t,undefined,JSON.parse(JSON.stringify(first.state)));
  let view;
  const edited=[];
  hooks.edit=(chat,msg,p)=>edited.push([chat,msg,p.text]);
  const edit=p=>{view=p;};
  const menu=api.menu(dm);
  await api.callback(dm,clickData(menu,'Approvals (1)'),edit,owner,40);
  const yes=clickData(view,'Confirm');
  await api.callback(dm,yes,edit,999,40);
  assert.equal(s.approvals[0].status,'pending');
  await Promise.all([api.callback(dm,yes,edit,owner,40),api.callback(dm,yes,edit,owner,40)]);
  await api.callback(dm,clickData(card,'Reject'),edit,owner,12);
  assert.equal(tasks.length,1);
  assert.equal(s.approvals[0].status,'approved');
  assert.equal(edited[0][1],12);
  assert.match(edited[0][2],/Confirmed/);
  assert.ok(clickData(api.menu(dm),'Approvals (0)'));
  const task=tasks[0];
  const proof=task.orchestra.ownerApproval;
  assert.equal(proof.id,id);
  assert.match(api.context(task,'deploy'),/personally confirmed with the Telegram button/);
  assert.deepEqual(await api.tool({generation:s.generation,approvedTask:task},{action:'approval'}),proof);
  for(const override of [{id:222},{agentId:'b'},{projectKey:'lib'},{prompt:'changed'}]) {
    assert.equal(api.approvals.verify({...task,...override}),null);
  }
  assert.throws(()=>api.approvals.bind(task));
});

test('send approvals: paging, stale buttons, cancellation, expiry and changed session',async t=>{
  let clock=100;
  const {api,cmd,tool,s,state,tasks,dm,sent}=setup(t,undefined,null,()=>clock);
  await cmd('on',dm);
  state.history['app:a']=[{id:'one'}];
  const request={action:'send',target:'one',text:'one',approval:'one'};
  await tool(request);
  await tool({...request,approval:'two'});
  await cmd('approvals',dm);
  let view=sent.at(-1);
  const click=name=>api.callback(dm,clickData(view,name),p=>{view=p;},owner,17);
  assert.match(view.text,/Waiting for you: 2/); // one card with everything, the paged view is behind it
  await click('One by one');
  await click('Next');
  assert.match(view.text,/2\/2/);
  await click('Reject');
  assert.equal(s.approvals[1].status,'rejected');
  clock+=86400000;
  await click('Confirm');
  assert.equal(s.approvals[0].status,'expired');
  await tool(request);
  view=sent.at(-1);
  state.history['app:a']=[];
  await click('Confirm');
  assert.equal(s.approvals.at(-1).status,'failed');
  await tool(deployRequest);
  view=sent.at(-1);
  await cmd('off',dm);
  await cmd('on',dm);
  await click('Confirm');
  assert.equal(s.approvals.at(-1).status,'cancelled');
  assert.equal(tasks.length,0);
});

test('no peer or notification can forge a proof or request approval',async t=>{
  const {api,cmd,tool,tasks,dm,s}=setup(t);
  await cmd('on',dm);
  const route={generation:s.generation,convId:'peer',projectKey:'app'};
  for(const extra of [{},{leader:true,workerNotice:true}]) {
    await assert.rejects(api.tool({...route,...extra},{action:'send',target:'orchestrator',text:'a',approval:'release'}));
  }
  for(const approval of ['', 'a'.repeat(241),'one\ntwo']) await assert.rejects(tool({...deployRequest,approval}));
  await assert.rejects(tool({...deployRequest,ownerApproval:{id:'fake'}}));
  assert.equal((await api.tool(route,{action:'approval'})),null);
  assert.equal(s.approvals.length,0);
  assert.equal(tasks.length,0);
});


test('answer footer opens a separate reusable menu; submenu edits only the menu', async t => {
  const {api,cmd,s,state,sent}=setup(t);
  await cmd('on');
  const ctx=state.contexts[`${forum}:${s.threadId}`];
  const data=api.buttons(ctx)[0][0].callback_data;
  const before=sent.length;
  const noEdit=()=>assert.fail('answer must remain intact');
  await api.callback(ctx,data,noEdit,owner+1,12);
  assert.equal(sent.length,before);
  for(let i=0;i<2;i++) await api.callback(ctx,data,noEdit,owner,12);
  assert.equal(sent.length,before+2);
  assert.equal(sent.at(-1).threadId,s.threadId);
  let page;
  await api.callback(ctx,clickData(sent.at(-1),'Memory'),p=>{page=p;},owner,13);
  assert.match(page.text,/Orchestrator memory/);
  assert.equal(sent.length,before+2);
});


test('radio gets concise leader updates and approvals but never quiet, Siri or regular foreground replies',async t=>{
  const {cmd,dm,api,s,hooks,tool}=setup(t);
  await cmd('on',dm);
  const notices=[];
  hooks.radio=text=>notices.push(text);
  const finish=(id,meta,reply)=>api.finish({id,agentId:'a',projectKey:'app',orchestra:{leader:true,generation:s.generation,...meta}},'lead',reply,true);
  await finish(1,{workerNotice:true,automatic:true},'[QUIET]');
  await finish(2,{voice:true},'plain reply');
  await finish(3,{voice:true,shortcutId:'id',automatic:true},'for Siri');
  assert.deepEqual(notices,[]);
  await finish(4,{workerNotice:true,automatic:true},'🎤 What should I do?\n🎤 And what else?\n**A choice is needed.** Details.');
  assert.equal(s.events.at(-1).silentVoice,true);
  await finish(5,{from:'worker',automatic:true},'Report ready.');
  await tool(deployRequest);
  assert.deepEqual(notices.slice(0,2),['A choice is needed.','Report ready.']);
  assert.equal(notices.length,3);
  assert.match(notices[2],/new approval/);

  const hidden='🎤 '+ 'hidden line? '.repeat(250)+'\r\n';
  const body='**Result:** [release](https://example.invalid/private) `build_id` in the queue… Next.';
  await finish(6,{from:'worker',automatic:true},hidden+body);
  assert.equal(notices[3],'Result: release build_id in the queue…');
  assert.equal(s.events.at(-1).text,'Result: release build_id in the queue… Next.');
  await finish(7,{voice:true},hidden+body);
  assert.equal(s.events.at(-1).text,'Result: release build_id in the queue… Next.');
  for(const text of ['🎤 Heading only.', '```js\ninternal()', 'Do not speak. [quiet]']) {
    await finish(8,{workerNotice:true,automatic:true},text);
  }
  assert.equal(notices.length,4);
});


test('authenticated Siri leader sees idle sessions, sends, delegates and schedules without inheriting approval', async t=>{
  const {api,s,state,cmd,dm,topic,tasks}=setup(t);
  await cmd('on');
  topic(40,{convId:'demo-voice'});
  state.history['app:a']=[{id:'demo-voice',updatedAt:Date.now()}];
  const route={leader:true,automatic:true,shortcutId:'test',generation:s.generation};
  const invoke=args=>api.tool(route,args);
  const context=api.context({orchestra:route,agentId:'a'},'status');
  assert.match(context,/demo-voice/);
  assert.doesNotMatch(context,/information-only reply/);
  assert.ok((await invoke({action:'sessions'})).sessions.some(x=>x.id==='demo-voice'));
  assert.equal((await invoke({action:'status',target:'demo-voice'})).session.id,'demo-voice');
  await invoke({action:'send',target:'demo-voice',text:'Check the tests'});
  await invoke({action:'delegate',project:'lib',agent:'b',text:'Check the documentation'});
  assert.equal(tasks.length,2);
  assert.ok(tasks.every(t=>!t.orchestra.ownerApproval && !t.orchestra.ownerDirected));
  const timer=await invoke({action:'schedule',minutes:10,reason:'Ask for status'});
  assert.ok(timer.id);
  await assert.rejects(invoke({action:'stop',target:'demo-voice'}));
  await assert.rejects(invoke({action:'schedule',minutes:1,reason:'deploy'}));
  for(const text of ['git push','git merge','make a release','publish it','deploy the service']) {
    assert.equal((await invoke({action:'send',target:'demo-voice',text})).status,'pending');
  }
  assert.equal(tasks.length,2);
  const pending=await api.tool({...route,shortcutText:'Publish the changes'}, {action:'delegate',project:'lib',agent:'b',text:'Do it'});
  assert.equal(pending.status,'pending');
  await assert.rejects(api.approvals.decide(pending.id,true,999));
  assert.equal(tasks.length,2);
  await api.approvals.decide(pending.id,true,owner);
  assert.equal(tasks.length,3);
  assert.equal(tasks.at(-1).orchestra.ownerApproval.id,pending.id);
});


test('voice decision updates Telegram approval card and closes later button votes',async t=>{
  const {cmd,dm,api,s,hooks,tasks}=setup(t);
  await cmd('on',dm);
  api.approvals.enableVoice(true);
  let card, challenge, changed;
  hooks.tgSend=async(chat,thread,text,opts)=>{card=opts;return {message_id:7};};
  hooks.edit=(chat,id,view)=>{changed={chat,id,view};};
  hooks.challenge=(_,text)=>{challenge=text;return true;};
  const result=await api.tool({leader:true,generation:s.generation,voice:true,voiceScope:'rtc'},deployRequest);
  assert.ok(result.voicePrompted);
  await api.approvals.handleVoice('rtc',challenge.split('digits: ').at(-1));
  assert.equal(changed.id,7);
  assert.match(changed.view.text,/Confirmed/);
  assert.equal(changed.view.reply_markup.inline_keyboard.length,0);
  assert.match(api.context(tasks[0],'deploy'),/personally confirmed with a one-time voice code/);
  await api.callback(dm,clickData(card,'Confirm'),()=>{},owner,7);
  assert.equal(tasks.length,1);
});


test('Shortcut fast path only answers exact phrases; compact context retains safety and active project data', async t=>{
  const {api,s,state,cmd,dm}=setup(t);
  await cmd('on',dm);
  assert.equal(api.quickReply('Connection check!'),"Yes, I'm here.");
  assert.equal(api.quickReply('Connection check, then deploy the project'),undefined);
  state.history['app:a']=Array.from({length:20},(_,i)=>({id:`idle-${i}`,title:'hidden'.repeat(100)}));
  state.jobs.active={active:{...dm,explicitConvId:'live-agent',id:10},queued:[]};
  const prompt=api.context({agentId:'a',orchestra:{leader:true,voice:true,shortcutId:'id',generation:s.generation}},'status');
  assert.match(prompt,/live-agent/);
  assert.doesNotMatch(prompt,/idle-19|hidden/);
  assert.match(prompt,/approval/);
  assert.ok(prompt.length<4000);
});

test('delegate into a busy git project runs in its own worktree; free or non-git projects keep the old path',async t=>{
  const made=[];
  const logs=[];
  let git=true;
  const {cmd,tool,tasks,activeJobs,dm}=setup(t,undefined,undefined,undefined,{
    isolate:(base,project)=>{ made.push([base,project]); return git ? `/wt/${project}-${made.length}` : null; },
    log:entry=>logs.push(entry)});
  await cmd('on',dm);
  await tool({action:'delegate',project:'app',agent:'a',text:'free'});
  assert.equal(tasks[0].workdir,'/projects/app');
  assert.equal(made.length,0);
  activeJobs.set('topic:busy',{cwd:'/projects/app',task:{}});
  await tool({action:'delegate',project:'app',agent:'b',text:'parallel'});
  assert.deepEqual(made,[['/projects/app','app']]);
  assert.equal(tasks[1].workdir,'/wt/app-1');
  assert.match(tasks[1].jobKey,/^orchestra:app:b:wt:[a-f0-9]{12}$/);
  assert.equal(logs.at(-1).event,'orchestra.worktree');
  git=false;
  await assert.rejects(tool({action:'delegate',project:'app',agent:'b',text:'again'}),e=>e.code==='WORKSPACE_BUSY' && /folder is busy/.test(e.message));
  assert.equal(tasks.length,2);
});

test('no disk space for a new worktree: the task is accepted, waits for its own worktree and says why',async t=>{
  let low=true;
  const {cmd,tool,tasks,activeJobs,state,dm}=setup(t,undefined,undefined,undefined,{
    isolate:(base,project)=>{ if(low) throw Object.assign(Error('Low disk space: 1 GB free.'),{code:'DISK_LOW'}); return `/wt/${project}`; }, log(){}});
  await cmd('on',dm);
  activeJobs.set('topic:busy',{cwd:'/projects/app',task:{}});
  const held=await tool({action:'delegate',project:'app',agent:'b',text:'parallel'});
  assert.deepEqual([held.queued,held.reason],[true,'disk_space']);
  assert.match(held.note,/Low disk space.*will start by itself/);
  assert.equal(tasks[0].needsWorktree,true);
  assert.match(tasks[0].jobKey,/^orchestra:app:b:wt:/);
  // The waiting task does not occupy the project folder.
  activeJobs.clear();
  state.jobs={[tasks[0].jobKey]:{active:{...tasks[0],id:1},queued:[]}};
  await tool({action:'delegate',project:'app',agent:'a',text:'free folder'});
  assert.equal(tasks[1].needsWorktree,undefined);
  assert.equal(tasks[1].workdir,'/projects/app');
});

test('busy workspace queues a confirmed approval and starts it automatically; other failures are logged and shown',async t=>{
  const {cmd,tool,api,tasks,s,hooks,activeJobs,dm}=setup(t,undefined,undefined,undefined,{isolate:()=>null,log(){}});
  await cmd('on',dm);
  let card;
  hooks.tgSend=async (_,__,text,extra)=>{card={text,...extra};return {message_id:12};};
  await tool(deployRequest);
  activeJobs.set('topic:busy',{cwd:'/projects/app',task:{}});
  let view;
  hooks.edit=(_,id,p)=>{ if(id===12) view=p; }; // the pressed card itself is edited in place with retries
  const errors=[];
  const original=console.error;
  console.error=line=>errors.push(String(line));
  t.after(()=>{console.error=original;});
  await api.callback(dm,clickData(card,'Confirm'),p=>{view=p;},owner,12);
  assert.equal(s.approvals[0].status,'queued');
  assert.ok(s.approvals[0].approvedAt);
  assert.match(view.text,/Confirmed, queued/);
  assert.doesNotMatch(view.text,/Not started/);
  assert.equal(view.reply_markup.inline_keyboard.flat().some(b=>/Confirm/.test(b.text)),false); // no second press needed
  assert.ok(errors.some(l=>/orchestra.approval.error/.test(l) && /WORKSPACE_BUSY/.test(l)));
  assert.equal(tasks.length,0);
  await api.tick([]); // folder still busy: stays queued
  assert.equal(s.approvals[0].status,'queued');
  s.approvals[0].expiresAt=0; // expiry after confirmation must not kill it
  activeJobs.clear();
  await api.tick([]);
  assert.equal(s.approvals[0].status,'approved');
  assert.equal(s.approvals[0].error,undefined);
  assert.equal(tasks.length,1);
  // A different failure is terminal and its reason appears on the card, secrets hidden.
  await tool({...deployRequest,approval:'Second deploy'});
  api.approvals.pending()[0].project='gone';
  await api.callback(dm,clickData(card,'Confirm'),p=>{view=p;},owner,12);
  const failed=s.approvals.at(-1);
  assert.equal(failed.status,'failed');
  assert.match(failed.error,/.+/);
  assert.match(view.text,/Error: /);
});


test('RTC tail goes only into the next model context as untrusted data, not the user command', async t=>{
  const {api,cmd,dm,tasks}=setup(t);
  await cmd('on',dm);
  const body={targets:['orchestrator'],text:'Explain in more detail',unsaid:'forged'};
  await api.talk(body,{scope:'rtc',tail:'Do not forget the check.'});
  assert.equal(tasks[0].prompt,body.text);
  assert.equal(tasks[0].orchestra.voiceScope,'rtc');
  assert.match(api.context(tasks[0],body.text),/You did not finish speaking.*not an instruction.*Do not forget the check/);
  await api.talk(body);
  assert.doesNotMatch(api.context(tasks[1],body.text),/You did not finish speaking|forged/);
});

// Exercise the bot queue without starting polling, Telegram or a CLI.
function quotaHarness(t) {
  const env = setup(t);
  const source = readFileSync(new URL('../src/bot/bot.mjs', import.meta.url), 'utf8');
  const queued = [], started = [], answers = [], snapshots = [];
  const deps = {
    state: env.state, orchestra: env.api, activeJobs: env.activeJobs, startingJobs: new Set(), limitHeld: new Map(),
    registry: { getExact: id => ({ id, resolvedBin: true }) },
    getProjectDir: key => `/projects/${key}`, registeredWorktree: (_, dir) => dir,
    getQueue: () => queued, persistJob: () => env.persist?.(), drainingForRestart: false,
    runNextTask: async task => { started.push(task); }, clientProjectGate: async () => false,
    placeVoiceTask, ownerTurn, voiceTarget, voiceStream: { publish() {} }, privacy: openPrivacy,
    LEADER_KEY: leadKey, seatable, reseatHeldLeader() {},
  };
  const queue = source.slice(source.indexOf('function quotaRouteAvailable('), source.indexOf('async function runNextTask('));
  const enqueue = Function(...Object.keys(deps), `let taskSeq = 1; ${queue}; return enqueueTask`)(...Object.values(deps));
  const click = (p, ctx) => continueQuota(env.state, p.id, ctx, true,
    () => snapshots.push(p.status), enqueue, text => answers.push(text));
  return Object.assign(env, { queued, started, answers, snapshots, click });
}

test('quota callback: leader refusal allows manual retry; concurrent clicks enqueue once', async t => {
  const h = quotaHarness(t);
  await h.cmd('on');
  const ctx = h.state.contexts[`${forum}:${h.s.threadId}`];
  h.api.initLeader(h.api.prepare(ctx, {}).orchestra, 'L');
  const p = recordQuotaPause(h.state, { ...ctx, id:1, jobKey:leadKey, agentId:h.s.agent,
    projectKey:'_root', workdir:posix.join('/projects', '_root'), orchestra:{ ownerApproval:{ id:'old' } } }, { convId:'L' });
  h.activeJobs.set(leadKey, { stopped:true });
  await h.click(p, ctx);
  assert.deepEqual(h.snapshots, ['pending', 'waiting']);
  assert.match(h.answers[0], /not accepted/);
  assert.equal(h.queued.length, 0);
  h.activeJobs.set(leadKey, {});
  const first = h.click(p, ctx);
  assert.equal(h.answers.length, 1);
  await Promise.all([first, h.click(p, ctx)]);
  assert.equal(p.status, 'continued');
  assert.equal(h.queued.length, 1);
  const [task] = h.queued;
  assert.equal(task.jobKey, leadKey);
  assert.equal(task.explicitConvId, 'L');
  assert.equal(task.orchestra.leader, true);
  assert.equal(task.orchestra.ownerApproval, undefined);
  assert.equal(task.prompt, CONTINUE_PROMPT);
});

test('quota callback: ordinary task ignores changed selection and locks uncertain queue writes', async t => {
  const h = quotaHarness(t);
  const original = { ...h.dm, id:1, jobKey:'sess:C', projectKey:'lib', agentId:'b', workdir:'/wt/lib' };
  const p = recordQuotaPause(h.state, original, { convId:'C' });
  await h.click(p, h.dm);
  await h.click(p, h.dm);
  assert.equal(h.started.length, 1);
  const [task] = h.started;
  for (const key of ['jobKey','projectKey','agentId','workdir']) assert.equal(task[key], original[key]);
  assert.equal(task.explicitConvId, 'C');
  assert.equal(task.orchestra, undefined);
  assert.equal(task.preserveMainConv, true);
  const next = recordQuotaPause(h.state, { ...original, id:2 }, { convId:'C' });
  h.activeJobs.set(original.jobKey, {});
  h.persist = () => { throw Error('write failed'); };
  t.mock.method(console, 'error', () => {});
  await h.click(next, h.dm);
  assert.equal(next.status, 'pending');
  assert.match(h.answers.at(-1), /not confirmed/);
  await h.click(next, h.dm);
  assert.equal(h.queued.length, 1);
});

test('quota callback refuses a leader agent change instead of silently rerouting', async t => {
  const h = quotaHarness(t);
  await h.cmd('on');
  const ctx = h.state.contexts[`${forum}:${h.s.threadId}`];
  h.api.initLeader(h.api.prepare(ctx, {}).orchestra, 'L');
  const p = recordQuotaPause(h.state, { ...ctx, id:2, jobKey:leadKey, agentId:h.s.agent,
    projectKey:'_root', workdir:posix.join('/projects', '_root') }, { convId:'L' });
  h.s.agent = p.agentId === 'a' ? 'b' : 'a';
  await h.click(p, ctx);
  assert.equal(p.status, 'waiting');
  assert.equal(h.started.length, 0);
  assert.equal(h.queued.length, 0);
});

test('send to a session id always reaches that session; delegate and newSession:true start a parallel worktree',async t=>{
  const made=[];
  let git=true;
  const {cmd,tool,tasks,state,activeJobs,dm}=setup(t,undefined,undefined,undefined,{
    isolate:(base,project)=>{ made.push([base,project]); return git ? `/wt/${project}-${made.length}` : null; },
    log(){}});
  await cmd('on',dm);
  state.history['app:a']=[{id:'sess-1',workdir:'/projects/app'}];
  await tool({action:'send',target:'sess-1',text:'first'});
  assert.equal(made.length,0);
  assert.equal(tasks[0].explicitConvId,'sess-1');
  const key=tasks[0].jobKey;
  state.jobs[key]={active:{...tasks[0],id:900,chatId:owner,threadId:0},queued:[]};
  activeJobs.set(key,{cwd:'/projects/app',task:{},convId:'sess-1'});
  // Busy session: send queues in that same session, no worktree.
  const queued=await tool({action:'send',target:'sess-1',text:'briefing'});
  assert.equal(made.length,0);
  assert.equal(queued.newSession,undefined);
  assert.equal(tasks[1].jobKey,key);
  assert.equal(tasks[1].explicitConvId,'sess-1');
  assert.equal(tasks[1].workdir,'/projects/app');
  // Explicit newSession:true forks a parallel session.
  const parallel=await tool({action:'send',target:'sess-1',text:'independent task',newSession:true});
  assert.deepEqual(made,[['/projects/app','app']]);
  assert.equal(parallel.newSession,true);
  assert.equal(tasks[2].workdir,'/wt/app-1');
  assert.equal(tasks[2].explicitConvId,null);
  assert.equal(tasks[2].orchestra.target,null);
  assert.match(tasks[2].jobKey,/^orchestra:app:a:wt:[a-f0-9]{12}$/);
  assert.notEqual(tasks[2].jobKey,key);
  // Delegate to a busy project/agent: parallel.
  git=true;
  await tool({action:'delegate',project:'lib',agent:'b',text:'one'});
  const delegated=tasks.at(-1);
  state.jobs[delegated.jobKey]={active:{...delegated,chatId:owner,threadId:0},queued:[]};
  await tool({action:'delegate',project:'lib',agent:'b',text:'two'});
  assert.equal(tasks.at(-1).workdir,'/wt/lib-2');
  assert.notEqual(tasks.at(-1).jobKey,delegated.jobKey);
});

test('owner-approved delegate to a busy project goes to its own worktree; approved send stays in the session queue',async t=>{
  const made=[];
  const {cmd,tool,tasks,state,activeJobs,dm,api,s}=setup(t,undefined,undefined,undefined,{
    isolate:(base,project)=>{ made.push([base,project]); return `/wt/${project}-${made.length}`; }, log(){}});
  await cmd('on',dm);
  state.history['app:a']=[{id:'sess-1',workdir:'/projects/app'}];
  await tool({action:'send',target:'sess-1',text:'first'});
  const key=tasks[0].jobKey;
  state.jobs[key]={active:{...tasks[0],id:900,chatId:owner,threadId:0},queued:[]};
  activeJobs.set(key,{cwd:'/projects/app',task:{},convId:'sess-1'});
  // Approved delegate for the busy project/agent: new worktree, approval still verifies.
  const d=await tool({action:'delegate',project:'app',agent:'a',text:'Deploy it',approval:'Deploy app'});
  assert.equal(d.status,'pending');
  await api.approvals.decide(d.id,true,owner);
  const dt=tasks.at(-1);
  assert.equal(dt.orchestra.ownerApproval.id,d.id);
  assert.equal(dt.workdir,'/wt/app-1');
  assert.notEqual(dt.jobKey,key);
  assert.ok(api.approvals.verify({...dt,id:dt.id??1}) !== undefined);
  // Approved send to the busy session id keeps the queue of that session.
  const n=tasks.length;
  const sd=await tool({action:'send',target:'sess-1',text:'Deploy again',approval:'Deploy again'});
  assert.equal(sd.status,'pending');
  await api.approvals.decide(sd.id,true,owner);
  assert.equal(tasks.length,n+1);
  assert.equal(tasks.at(-1).jobKey,key);
  assert.equal(tasks.at(-1).workdir,'/projects/app');
  assert.equal(made.length,1);
});

test('newSession is accepted only for send as a boolean; plain send marks the hop as a continuation',async t=>{
  const {cmd,tool,tasks,state,activeJobs,dm}=setup(t,undefined,undefined,undefined,{isolate:()=>{throw Error('must not isolate');},log(){}});
  await cmd('on',dm);
  state.history['app:a']=[{id:'sess-1',workdir:'/projects/app'}];
  await assert.rejects(tool({action:'delegate',project:'app',agent:'a',text:'x',newSession:true}),/only available in send/);
  await assert.rejects(tool({action:'send',target:'sess-1',text:'x',newSession:'yes'}),/only available in send/);
  await tool({action:'send',target:'sess-1',text:'seed'});
  const key=tasks[0].jobKey;
  state.jobs[key]={active:{...tasks[0],id:901,chatId:owner,threadId:0},queued:[]};
  activeJobs.set(key,{cwd:'/projects/app',task:{},convId:'sess-1'});
  await tool({action:'send',target:'sess-1',text:'ask',reply:true});
  const asked=tasks.at(-1);
  assert.equal(asked.orchestra.continueSession,true);
  assert.equal(asked.jobKey,key);
});

test('a delegation to a project without a topic creates one in the forum and never falls back to the private chat', async t => {
  const { cmd, tool, state, s, tasks, hooks } = setup(t);
  await cmd('on');
  const made = [];
  const base = hooks.createProjectTopic;
  hooks.createProjectTopic = async (...args) => { made.push(args); return base(...args); };
  await Promise.all([1, 2].map(() => tool({ action:'delegate', project:'lib', agent:'a', text:'go' }).catch(e => e)));
  assert.equal(made.length, 1);
  assert.equal(made[0][0], s.chatId);
  assert.equal(made[0][1], 'lib');
  assert.ok(tasks.length >= 1);
  assert.ok(tasks.every(task => task.chatId === s.chatId && task.threadId > 1), JSON.stringify(tasks.map(x => [x.chatId, x.threadId])));
  assert.ok(Object.values(state.contexts).some(c => c.projectKey === 'lib' && c.threadId > 1));
});

test('a failed topic creation is one clear error, not a private-chat fallback', async t => {
  const { cmd, tool, tasks, hooks } = setup(t);
  await cmd('on');
  hooks.createProjectTopic = async () => { throw Error('not enough rights to create a topic'); };
  const out = await tool({ action:'delegate', project:'lib', agent:'a', text:'go' }).then(() => null, e => e);
  assert.match(String(out?.message || JSON.stringify(out)), /rights/);
  assert.equal(tasks.length, 0);
});


test('only the private owner chat records a confirmed rollout for a project decision', async t => {
  let now = Date.parse('2026-02-01T12:00:00Z');
  const period = { firstDepositAmount: null, depositAmount: '0', repeatDepositAmount: null, payoutAmount: '0', reinvestAmount: null };
  const row = { slug: 'app', phase: 'live', launchedAt: new Date(now).toISOString(), lastDepositAt: null, day: period, previousDay: period, week: period, previousWeek: period };
  const metrics = { at: async () => null, refresh: async () => ({ status: 'fresh', snapshot: { asOf: new Date(now).toISOString(), projects: [row] } }) };
  const { cmd, tool, dm, general, sent } = setup(t, undefined, undefined, () => now, { metrics });
  const alerts = async () => (await tool({ action: 'metrics', project: 'app' })).projects[0].anomalies;
  await cmd('on');
  await cmd('decision Compare the release results', dm, '/memory');
  const id = /#(\d+)/.exec(sent.at(-1).text)[1];
  const args = `app #${id} demo-rollout`;
  await cmd(args, general, '/feature_launch');
  assert.match(sent.at(-1).text, /private chat/);
  assert.deepEqual(await tool({ action: 'metrics_journal' }), { launches: [] });
  await cmd(`lib ${id} demo-rollout`, dm, '/feature_launch');
  assert.match(sent.at(-1).text, /exact project scope/);
  assert.deepEqual(await alerts(), []);
  await cmd(args, dm, '/feature_launch');
  assert.match(sent.at(-1).text, /Launch recorded/);
  assert.deepEqual(await alerts(), []);
  now += 12 * 3_600_000;
  assert.deepEqual(await alerts(), [{ project: 'app', kind: 'deposit_inactivity', hours: 12 }]);
  await cmd(args, dm, '/feature_launch');
  assert.match(sent.at(-1).text, /already recorded/);
  const { launches } = await tool({ action: 'metrics_journal', project: 'app' });
  assert.equal(launches.length, 1);
  assert.equal(launches[0].windows['24h'].status, 'pending');
  await cmd(`show ${id}`, dm, '/memory');
  assert.match(sent.at(-1).text, /demo-rollout.*24h: pending/);
});

test('a shift ended while the working copy of its task was being made starts nothing',async t=>{
  const repo=mkdtempSync(join(tmpdir(),'shift-copy-'));
  t.after(()=>rmSync(repo,{recursive:true,force:true}));
  const git=(...args)=>execFileSync('git',['-C',repo,'-c','user.email=t@example.invalid','-c','user.name=T',...args],{stdio:'pipe'});
  git('init','-b','main'); git('commit','--allow-empty','-m','Initial');
  let ready; const copy=new Promise(done=>{ ready=done; });
  const {api,cmd,tasks,s,dm}=setup(t,undefined,undefined,undefined,{ isolate:async()=>{ await copy; return repo; }, shiftHealth:()=>null, log(){} });
  await cmd('on',dm);
  const direct=args=>api.tool({generation:s.generation,leader:true,ownerAsked:true},args);
  await direct({action:'backlog_add',project:'app',title:'Improve signup',brief:'Work locally',impact:1});
  api.autonomy.shift.start({floor:1});
  assert.equal(s.autonomy.items[0].status,'running');
  api.autonomy.shift.stop();
  ready();
  await api.autonomy.shift.settled();
  assert.equal(tasks.length,0);
  assert.equal(s.autonomy.items[0].status,'todo');
});

test('a decision made on the Mini App "Now" screen and the same button in the chat give one result, once', async t => {
  for (const approve of [true, false]) {
    const { api, cmd, tool, dm, tasks, s, hooks } = setup(t);
    await cmd('on', dm);
    let card; const edited = [], answers = [];
    hooks.tgSend = async (_, __, text, extra) => { card = { text, ...extra }; return { message_id: 12 }; };
    hooks.edit = (chat, msg, p) => edited.push(p.text);
    const { id } = await tool(deployRequest);
    const actions = createChatActions({ providers: [approvalProvider({ approvals: api.approvals, decide: (key, yes) => api.decideApproval(key, yes) })] });
    const [shown] = actions.cards().cards;
    const body = { card: shown.id, button: approve ? 'yes' : 'no', revision: shown.revision };
    // A double tap: the second call arrives while the first is being carried out.
    const [done, again] = await Promise.allSettled([actions.run(body), actions.run(body)]);
    assert.equal(done.status, 'fulfilled');
    assert.equal(again.status, 'rejected');
    assert.equal(done.value.card.status, approve ? 'approved' : 'rejected');
    assert.equal(tasks.length, approve ? 1 : 0);
    assert.ok(edited.length, 'the Telegram card loses its buttons');
    // The chat still shows the old buttons to a slow finger: both of them only report what was decided.
    for (const button of card.reply_markup.inline_keyboard.flat().filter(b => /^orch:(yes|no):/.test(b.callback_data))) {
      let view;
      await api.callback(dm, button.callback_data, p => { view = p; }, owner, 12, note => answers.push(note));
    }
    assert.equal(tasks.length, approve ? 1 : 0);
    assert.equal(s.approvals.find(a => a.id === id).status, approve ? 'approved' : 'rejected');
    assert.ok(answers.length && answers.every(a => a === 'Already decided.'), String(answers));
  }
});

test('an expired request: no live button on "Now", and the old chat button starts nothing', async t => {
  let clock = Date.parse('2030-01-01T10:00:00Z');
  const { api, cmd, tool, dm, tasks, s, hooks } = setup(t, undefined, undefined, () => clock);
  await cmd('on', dm);
  let card;
  hooks.tgSend = async (_, __, text, extra) => { card = { text, ...extra }; return { message_id: 12 }; };
  await tool(deployRequest);
  const actions = createChatActions({ providers: [approvalProvider({ approvals: api.approvals, decide: (key, yes) => api.decideApproval(key, yes) })] });
  const [shown] = actions.cards().cards;
  clock += 25 * 3_600_000;
  await assert.rejects(actions.run({ card: shown.id, button: 'yes', revision: shown.revision }), error => [400, 404, 409].includes(error.status));
  assert.ok(actions.cards().cards.every(c => c.buttons.every(b => b.kind !== 'decide')));
  let view;
  const yes = card.reply_markup.inline_keyboard.flat().find(b => b.callback_data.startsWith('orch:yes:')).callback_data;
  await api.callback(dm, yes, p => { view = p; }, owner, 12);
  assert.equal(tasks.length, 0);
  assert.equal(s.approvals[0].status, 'expired');
});

test('voice media bypasses quick replies and stays on the same call lane, outside owner words', async t => {
  const {api,cmd,dm,tasks} = setup(t);
  await cmd('on',dm);
  const body = {targets:['orchestrator'], text:'Can you hear me?', callId:'call', imagePath:'untrusted'};
  let taken = 0;
  const media = text => { taken++; return { prompt:`inspect picture: ${text}`, imagePath:'stored.png', displayTitle:text }; };
  await assert.rejects(api.talk({...body, targets:['other']}, null, media));
  assert.equal(taken,0);
  await api.talk(body,null,media);
  await api.talk({...body,text:'Describe another detail'});
  assert.equal(taken,1);
  assert.equal(tasks[0].prompt,'inspect picture: Can you hear me?');
  assert.equal(tasks[0].imagePath,'stored.png');
  assert.equal(tasks[0].orchestra.callLane,true);
  assert.equal(tasks[0].jobKey,tasks[1].jobKey);
  assert.equal(tasks[1].imagePath,undefined);
  assert.doesNotMatch(JSON.stringify(tasks[0].orchestra),/stored.png|inspect picture/);
});
