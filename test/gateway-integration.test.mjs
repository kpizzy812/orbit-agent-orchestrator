import test from 'node:test';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const gatewayPath = fileURLToPath(new URL('../src/gateway/gateway.mjs', import.meta.url));

const adminHome = os.userInfo().homedir;
const projects = path.join(adminHome, 'projects');
const skip = process.getuid?.() !== 0 || !fs.existsSync(projects);
// The gateway requires admin paths under the privileged account home.
function gatewayFixture() {
  const tmp = fs.realpathSync(os.tmpdir());
  return fs.mkdtempSync(path.join(tmp.startsWith(adminHome + path.sep) ? tmp : adminHome, 'agy-gw-'));
}

test('gateway dispatches trusted owner group updates through IPC without contacting Telegram',
  { skip }, async (t) => {
    const fixture = gatewayFixture();
    const data = path.join(fixture, 'data');
    const envFile = path.join(fixture, 'admin.conf');
    const mapFile = path.join(fixture, 'users.json');
    const captured = path.join(fixture, 'sent.json');
    const preload = path.join(fixture, 'mock-fetch.mjs');
    fs.mkdirSync(data, { mode: 0o700 });
    fs.writeFileSync(envFile, 'DEFAULT_AGENT=claude\n', { mode: 0o600 });
    fs.writeFileSync(mapFile, JSON.stringify([
      { telegramId: 123, uid: 0, gid: 0, home: adminHome, admin: true, defaultAgent: 'claude' },
    ]), { mode: 0o600 });
    fs.writeFileSync(preload, `import fs from 'node:fs';
let first = true;
globalThis.fetch = async (url, options) => {
  const method = String(url).split('/').at(-1);
  if (method === 'getUpdates') {
    if (first) {
      first = false;
      return Response.json({ ok: true, result: [{ update_id: 42, message: {
        chat: { id: -789, type: 'supergroup', is_forum: true },
        from: { id: 123 }, text: '/start', message_id: 9,
        is_topic_message: true, message_thread_id: 10, reply_to_message: { message_id: 8 },
      } }] });
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    return Response.json({ ok: true, result: [] });
  }
  if (method === 'sendMessage') {
    fs.writeFileSync(process.env.AGY_TEST_CAPTURE, options.body);
    return Response.json({ ok: true, result: { message_id: 10 } });
  }
  throw new Error('Unexpected request: ' + method);
};\n`, { mode: 0o600 });
    const child = spawn(process.execPath, ['--import', preload, gatewayPath], {
      cwd: fixture,
      env: { BOT_TOKEN: '12345678:FAKE_TEST_TOKEN_NOT_REAL', AGY_USERS_FILE: mapFile,
        AGY_ADMIN_ID: '123', AGY_ADMIN_DATA_DIR: data, AGY_ADMIN_ENV_FILE: envFile,
        AGY_GATEWAY_OFFSET_FILE: path.join(fixture, 'offset.json'), AGY_TEST_CAPTURE: captured },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = new Promise((resolve) => child.once('exit', resolve));
        child.kill();
        await exited;
      }
      fs.rmSync(fixture, { recursive: true, force: true });
    });
    let errors = '';
    let logs = '';
    child.stderr.on('data', (chunk) => { errors += chunk; });
    child.stdout.on('data', (chunk) => { logs += chunk; });
    for (let i = 0; i < 100 && (!fs.existsSync(captured) || !logs.includes('Inbound sent to worker 42 9')) && child.exitCode === null; i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(fs.existsSync(captured), errors || 'No Telegram message captured');
    assert.match(logs, /Inbound message .*"replyToMessageId":8,"textLength":6/);
    assert.match(logs, /"fields":\["chat","from","is_topic_message","message_id","message_thread_id","reply_to_message","text"\]/);
    assert.match(logs, /Inbound sent to worker 42 9/);
    assert.doesNotMatch(logs, /\/start/);
    const body = JSON.parse(fs.readFileSync(captured, 'utf8'));
    assert.equal(body.chat_id, -789);
    assert.equal(body.message_thread_id, 10);
    assert.equal(JSON.parse(fs.readFileSync(path.join(fixture, 'offset.json'), 'utf8')).offset, 43);
    assert.ok(fs.existsSync(path.join(data, 'state.json')));
  });

test('gateway starts a worker for a saved loop without pending messages',
  { skip }, async (t) => {
    const fixture = gatewayFixture();
    const data = path.join(fixture, 'data');
    const mapFile = path.join(fixture, 'users.json');
    const envFile = path.join(fixture, 'admin.conf');
    const preload = path.join(fixture, 'mock-fetch.mjs');
    fs.mkdirSync(data, { mode: 0o700 });
    fs.writeFileSync(envFile, 'DEFAULT_AGENT=claude\n', { mode: 0o600 });
    fs.writeFileSync(mapFile, JSON.stringify([
      { telegramId: 123, uid: 0, gid: 0, home: adminHome, admin: true, defaultAgent: 'claude' },
    ]), { mode: 0o600 });
    fs.writeFileSync(path.join(data, 'state.json'), JSON.stringify({ jobs: {}, loops: {
      [`dm:123:_root:claude:${projects}`]: {
        revision: 1, goal: 'resume', chatId: 123, threadId: 0,
        projectKey: '_root', agentId: 'claude', workdir: projects,
        convId: null, runCount: 1, nextAt: Date.now() + 60000,
      },
    } }), { mode: 0o600 });
    fs.writeFileSync(preload, `globalThis.fetch = async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      return Response.json({ ok: true, result: [] });
    };\n`, { mode: 0o600 });
    const child = spawn(process.execPath, ['--import', preload, gatewayPath], {
      cwd: fixture,
      env: { BOT_TOKEN: '12345678:FAKE_TEST_TOKEN_NOT_REAL', AGY_USERS_FILE: mapFile,
        AGY_ADMIN_ID: '123', AGY_ADMIN_DATA_DIR: data, AGY_ADMIN_ENV_FILE: envFile,
        AGY_GATEWAY_OFFSET_FILE: path.join(fixture, 'offset.json') },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = new Promise((resolve) => child.once('exit', resolve));
        child.kill();
        await exited;
      }
      fs.rmSync(fixture, { recursive: true, force: true });
    });
    let errors = '';
    child.stderr.on('data', (chunk) => { errors += chunk; });
    const childrenFile = `/proc/${child.pid}/task/${child.pid}/children`;
    let workerPid;
    for (let i = 0; i < 100 && child.exitCode === null; i++) {
      try { workerPid = fs.readFileSync(childrenFile, 'utf8').trim(); } catch {}
      if (workerPid) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.match(workerPid || '', /^\d+$/, errors || 'Saved loop did not start a worker');
    assert.ok(fs.existsSync(path.join(data, 'state.json')));
  });


for (const configured of [true,false]) {
  test(configured ? 'gateway publishes only the stored owner-approved post once on duplicate Telegram updates'
    : 'gateway refuses a saved approval without TELEGRAM_POST_CHANNEL',
  {skip}, async t => {
    const dir=gatewayFixture();
    const put=(name,text)=>{const file=path.join(dir,name);fs.writeFileSync(file,text,{mode:0o600});return file;};
    const bytes=Buffer.from('89504e470d0a1a0a','hex');
    const coverHash=createHash('sha256').update(bytes).digest('hex');
    fs.mkdirSync(path.join(dir,'post-covers'));
    put('post-covers/'+coverHash,bytes);
    const approval={id:'a'.repeat(20),owner:123,kind:'post',status:'pending',generation:'g',expiresAt:Date.now()+60000,
      chatId:123,threadId:0,channel:'@demo_channel',summary:'Test',text:'<img src="tg://photo?id=cover"/><h1>Test</h1><p>'+'x'.repeat(1800)+'</p>',format:'html',coverHash,previewId:42};
    put('state.json',JSON.stringify({onboarding:{step:'done'},orchestra:{enabled:true,generation:'g',chatId:123,threadId:0,approvals:[approval]}}));
    const capture=path.join(dir,'requests');
    const preload=put('mock.mjs',`import fs from 'node:fs';
      let delivered=false;
      globalThis.fetch=async (url,options)=>{
        const method=String(url).split('/').at(-1);
        if(method==='getUpdates'){
          if(delivered){await new Promise(r=>setTimeout(r,50));return Response.json({ok:true,result:[]});}
          delivered=true;
          return Response.json({ok:true,result:[1,2].map(n=>({update_id:n,callback_query:{id:String(n),from:{id:123},
            data:'orch:yes:${approval.id}',message:{message_id:7,chat:{id:123,type:'private'}}}}))});
        }
        const body=options.body instanceof FormData ? {
          chat_id:options.body.get('chat_id'),rich_message:JSON.parse(options.body.get('rich_message')),
          cover:Buffer.from(await options.body.get('cover').arrayBuffer()).toString('hex')
        } : JSON.parse(options.body);
        fs.appendFileSync(process.env.CAPTURE,JSON.stringify({method,body})+'\\n');
        return Response.json({ok:true,result:{message_id:100}});
      };`);
    const child=spawn(process.execPath,['--import',preload,gatewayPath],{cwd:dir,env:{BOT_TOKEN:'123456:TEST',
      AGY_USERS_FILE:put('users.json',JSON.stringify([{telegramId:123,uid:0,gid:0,home:adminHome,admin:true,defaultAgent:'claude'}])),
      ...(configured ? {TELEGRAM_POST_CHANNEL:approval.channel} : {}),
      AGY_ADMIN_ID:'123',AGY_ADMIN_DATA_DIR:dir,AGY_ADMIN_ENV_FILE:put('admin.conf','DEFAULT_AGENT=claude'),
      AGY_GATEWAY_OFFSET_FILE:path.join(dir,'offset'),CAPTURE:capture},stdio:['ignore','ignore','pipe']});
    t.after(async()=>{
      if(child.exitCode===null){const exited=once(child,'exit');child.kill();await exited;}
      fs.rmSync(dir,{recursive:true,force:true});
    });
    let errors='',requests=[];
    child.stderr.on('data',d=>errors+=d);
    for(let i=0;i<100;i++){
      await new Promise(r=>setTimeout(r,50));
      if(fs.existsSync(capture)) requests=fs.readFileSync(capture,'utf8').trim().split('\n').map(l=>JSON.parse(l));
      if(requests.filter(x=>x.method==='editMessageText').length>=2) break;
    }
    const saved=JSON.parse(fs.readFileSync(path.join(dir,'state.json'),'utf8')).orchestra.approvals[0];
    assert.equal(saved.status,configured ? 'published' : 'failed',errors);
    assert.deepEqual(requests.filter(x=>x.method==='sendRichMessage'),configured ? [{method:'sendRichMessage',body:{chat_id:approval.channel,
      rich_message:{html:approval.text,media:[{id:'cover',media:{type:'photo',media:'attach://cover'}}]},cover:bytes.toString('hex')}}] : [],errors);
  });
}
