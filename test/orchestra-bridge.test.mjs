import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const bridge = fileURLToPath(new URL('../scripts/agent-bridge.mjs', import.meta.url));
const list = {method:'tools/list'};
const call = (action, args) => ({method:'tools/call', params:{name:`orchestra_${action}`, arguments:args}});
const tools = reply => reply.result.tools.filter(tool => tool.name.startsWith('orchestra_'));

function run(env, calls) {
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [bridge], {
      env:{PROJECTS_DIR:os.tmpdir(), AGY_CODEX_BRIDGE_ENABLED:'0', ...env}, timeout:5000,
    }, (error, stdout) => error ? reject(error) : resolve(stdout));
    child.stdin.end(calls.map((request, id) => JSON.stringify({jsonrpc:'2.0', id, ...request})).join('\n') + '\n');
  }).then(stdout => stdout.trim().split('\n').map(line => JSON.parse(line)).sort((a,b) => a.id-b.id));
}

async function route(t, respond) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orchestra-'));
  const socket = path.join(dir, 'task.sock');
  const server = net.createServer({allowHalfOpen:true}, conn => {
    let input = '';
    conn.setEncoding('utf8');
    conn.on('data', chunk => input += chunk);
    conn.on('end', () => conn.end(JSON.stringify(respond(JSON.parse(input)))));
  });
  t.after(() => {
    server.close();
    fs.rmSync(dir, {recursive:true, force:true});
  });
  server.listen(socket);
  await once(server, 'listening');
  return {AGY_FILE_SOCKET:socket, AGY_FILE_TOKEN:'task-token'};
}

test('orchestra tools require both task credentials, including direct calls', async () => {
  for (const env of [{}, {AGY_FILE_TOKEN:'token'}, {AGY_FILE_SOCKET:'/unused.sock'}]) {
    const [listing, result] = await run(env, [list, call('sessions')]);
    assert.deepEqual(tools(listing), []);
    assert.equal(result.result.isError, true);
    assert.match(result.result.content[0].text, /No active/);
  }
});

test('lists all actions and sends exactly the task token and orchestra payload', async t => {
  const actions = {
    publish_post:{text:'# Preview',format:'markdown',mode:'preview'}, account:{scope:'tasks',account:'reserve'}, shift:{op:'start',until:'08:00',sessions:4,projects:['repo']}, approval:{}, scope:{}, metrics:{project:'repo'}, metrics_journal:{project:'repo',decisionId:2,offset:3}, sessions:{}, send:{target:'orchestrator', text:'Done', reply:false},
    delegate:{project:'repo', agent:'agy', text:'Review', effort:'high', approval:'Push branch'}, recall:{text:'Goals'}, suggest:{text:'Lesson'},
    schedule:{reason:'Check', minutes:1.5, repeatMinutes:10, event:'stalled', target:'s1'},
    timers:{}, report:{id:'r-1', page:2}, cancel_timer:{id:'timer'}, status:{target:'s1'}, stop:{target:'s1'},
    backlog_add:{project:'repo',title:'Improve signup',brief:'Add a local test',depositImpact:2,dependsOn:['item-1']},
    backlog_update:{id:'item-1',status:'blocked'}, backlog_next:{}, backlog_list:{project:'repo',page:2},
    decision:{id:'d-1',actual:4,evidence:'Internal report',lesson:'Below baseline'}, journal:{due:true},
    card:{project:'repo'}, ruling:{op:'add',project:'repo',text:'Keep the old checkout',subject:'checkout redesign',kind:'keep'},
    goal:{project:'repo',type:'stability',target:2,weight:3},
  };
  const requests = [];
  const env = await route(t, request => {
    requests.push(request);
    return {ok:true, result:request.orchestra.action === 'send' ? 'Sent' : request.orchestra};
  });
  const [listing, ...results] = await run(env, [list, ...Object.entries(actions).map(([action, args]) =>
    call(action, action === 'sessions' ? undefined : args))]);
  const specs = tools(listing);
  assert.deepEqual(specs.map(s => s.name).sort(), Object.keys(actions).map(a => `orchestra_${a}`).sort());
  const schedule = specs.find(s => s.name === 'orchestra_schedule').inputSchema;
  const delegate=specs.find(s=>s.name==='orchestra_delegate').inputSchema;
  assert.ok(delegate.properties.effort.enum.includes('high'));
  assert.deepEqual(delegate.required, ['project','text']);
  assert.equal(delegate.properties.visual.type, 'boolean');
  assert.ok(!delegate.required.includes('effort'));
  assert.deepEqual(schedule.required, ['reason']);
  assert.deepEqual(schedule.properties.event.enum, ['completed','failed','stalled']);
  assert.equal(requests.length, results.length);
  for (const [i, [action, args]] of Object.entries(actions).entries()) {
    const orchestra = {action, ...args};
    assert.deepEqual(requests.find(r => r.orchestra.action === action), {token:'task-token', orchestra});
    const {isError, content} = results[i].result;
    assert.equal(isError, false);
    if (action === 'send') assert.equal(content[0].text, 'Sent');
    else assert.deepEqual(JSON.parse(content[0].text), orchestra);
  }
});

test('automatic visual delegation reaches the socket without provider or model', async t => {
  const requests = [];
  const env = await route(t, ({ orchestra }) => {
    requests.push(orchestra);
    return { ok:true, result:{ executor:'codex' } };
  });
  const args = { project:'demo', text:'Compare the screenshots', visual:true };
  const [reply] = await run(env, [call('delegate', args)]);
  assert.equal(reply.result.isError, false);
  assert.deepEqual(requests, [{ action:'delegate', ...args }]);
});

test('publication uses only the configured channel; previews work without configuration', async t => {
  const requests = [];
  const env = await route(t, ({orchestra}) => {
    requests.push(orchestra);
    return {ok:true, result:{status:orchestra.mode === 'preview' ? 'preview' : 'pending'}};
  });
  const channel = '@demo_channel';
  const post = args => call('publish_post', {text:'News', ...args});
  const [preview, implicit, explicit] = await run(env, [
    post({mode:'preview',channel}), post({channel}), post({mode:'channel'}),
  ]);
  assert.equal(preview.result.isError, false);
  for (const reply of [implicit, explicit]) {
    assert.equal(reply.result.isError, true);
    assert.match(reply.result.content[0].text, /TELEGRAM_POST_CHANNEL/);
  }
  const [listing, allowed, wrong] = await run({...env, TELEGRAM_POST_CHANNEL:` ${channel} `}, [
    list, post({channel}), post({channel:'@other_channel'}),
  ]);
  const spec = tools(listing).find(tool => tool.name === 'orchestra_publish_post');
  assert.deepEqual(spec.inputSchema.properties.channel.enum, [channel]);
  assert.equal(allowed.result.isError, false);
  assert.equal(wrong.result.isError, true);
  assert.deepEqual(requests, [
    {action:'publish_post',text:'News',mode:'preview',channel},
    {action:'publish_post',text:'News',channel},
  ]);
});

test('invalid arguments and unknown actions never reach the socket', async t => {
  const env = await route(t, () => assert.fail('Unexpected socket request'));
  const replies = await run(env, [
    call('delegate', {agent:'codex',project:'demo',text:'review',effort:'max'}),
    call('sessions', {action:'stop'}), call('timers', {token:'other'}), call('unknown'),
    call('send', {target:'s1', text:'hi', reply:1}), call('delegate', {agent:'agy', text:'hi'}),
    call('schedule', {reason:'check', event:'done'}), call('schedule', {reason:'check', minutes:'soon'}),
    call('stop', {target:' '}), call('status', []), call('cancel_timer', {}),
    call('metrics', {url:'https://example.org'}), call('metrics_journal', {decisionId:'not-a-number'}),
  ]);
  assert.equal(replies.length, 13);
  for (const reply of replies) assert.equal(reply.result.isError, true);
});

test('propagates expired task errors and blocks nested agents', async t => {
  let requests = 0;
  const env = await route(t, () => {
    requests++;
    return {ok:false, error:'Task expired'};
  });
  const [reply] = await run(env, [call('schedule', {reason:'check', event:'completed'})]);
  assert.equal(reply.result.isError, true);
  assert.equal(reply.result.content[0].text, 'Task expired');
  const nested = await run({...env, AGY_AGENT_BRIDGE_DEPTH:'1'}, [list, call('sessions')]);
  for (const response of nested) assert.match(response.error.message, /Nested/);
  assert.equal(requests, 1);
});

test('open-model slips are coerced and every refusal names a correct example call', async t => {
  const requests = [];
  const env = await route(t, request => { requests.push(request.orchestra); return {ok:true, result:'ok'}; });
  const replies = await run(env, [
    call('schedule', {reason:'check', minutes:'2'}), call('cancel_timer', {id:42}),
    call('delegate', {agent:'claude', text:'hi'}), call('send', {target:'s1'}), call('schedule', {minutes:1, reasn:'x'}),
  ]);
  assert.equal(replies[0].result.isError, false);
  assert.equal(replies[1].result.isError, false);
  assert.deepEqual(requests, [{action:'schedule', reason:'check', minutes:2}, {action:'cancel_timer', id:'42'}]);
  const text = replies.slice(2).map(r => r.result.content[0].text);
  assert.match(text[0], /Missing required argument: project\..*Correct call: orchestra_delegate \{"project":"<text>","text":"<text>"\}/);
  assert.match(text[1], /Missing required argument: text\..*Correct call: orchestra_send/);
  assert.match(text[2], /Unknown argument: reasn\. Allowed: minutes, reason, repeatMinutes, event, target\..*Correct call: orchestra_schedule/);
  assert.equal(requests.length, 2);
});

test('a private agent reaches a cloud agent only while the owner allows it, whatever tool it uses', async t => {
  let allowed = false;
  const asked = [];
  const env = await route(t, request => { asked.push(request); return {ok:true, allowed}; });
  const calls = ['ask_agent','generate_image','youtube_analyze'].map(name => ({method:'tools/call', params:{name,
    arguments: name === 'ask_agent' ? {agent:'agy', prompt:'private code', workdir:'/nonexistent'} : name === 'generate_image' ? {prompt:'private code', workdir:os.tmpdir(), output:'x.png'} : {url:'https://youtu.be/dQw4w9WgXcQ'}}}));
  const texts = async extra => (await run({...env, AGY_CODEX_BRIDGE_ENABLED:'1', AGY_CLOUD_CONTRACT:'1', ...extra}, calls)).map(reply => reply.result.content[0].text);
  for (const text of await texts()) assert.match(text, /off for the private agent/);
  assert.deepEqual(asked.map(request => request.cloudCheck), [true, true, true]);
  for (const text of await texts({AGY_FILE_SOCKET:''})) assert.match(text, /off for the private agent/, 'no bot to ask means no');
  allowed = true;
  assert.doesNotMatch((await run({...env, AGY_CLOUD_CONTRACT:'1'}, [calls[0]]))[0].result.content[0].text, /off for the private agent/);
  asked.length = 0;
  assert.doesNotMatch((await run(env, [calls[0]]))[0].result.content[0].text, /off for the private agent/);
  assert.deepEqual(asked, [], 'ordinary agents are not asked');
});

test('the content topic is offered only to the orchestrator and passes the reel as it is', async t => {
  const requests = [];
  const env = await route(t, ({ orchestra }) => { requests.push(orchestra); return { ok:true, result:{ queued:true } }; });
  const reel = { op:'add', title:'Reel', video_ru:'/projects/demo/reel.mp4', description_ru:'words', platforms:['One','Two'], date:'2027-01-04' };
  assert.equal(tools((await run(env, [list]))[0]).some(x => x.name === 'orchestra_content'), false);
  const [listing, added, wrong] = await run({ ...env, ORBIT_LEADER:'1' }, [list, call('content', reel), call('content', { op:'publish' })]);
  assert.ok(tools(listing).some(x => x.name === 'orchestra_content'));
  assert.equal(added.result.isError, false);
  assert.equal(wrong.result.isError, true);
  assert.deepEqual(requests, [{ action:'content', ...reel }]);
});
