import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { deliver, tenantEnv, needsRecovery, requestStatus } from '../src/gateway/tenant-runtime.mjs';
import { monitorUsers, registerAll } from '../src/gateway/tenant-monitor.mjs';
import { setupEndpoints, createSetupServer } from '../src/gateway/tenant-tma.mjs';
import { readiness } from '../src/bot/readiness.mjs';
import { authorizeWorkerRequest } from '../src/gateway/gateway-policy.mjs';

const one = {telegramId:123,uid:901,gid:901,login:'alice',home:'/home/alice',defaultAgent:'codex'};
const two = {telegramId:456,uid:902,gid:902,login:'bob',home:'/home/bob',defaultAgent:'claude',
  tmaDomain:'two.example.org',tmaPort:8992};
const shared = {AGY_SETUP_DOMAIN:'shared.example.org',AGY_SETUP_PORT:'8991'};
const token = '123:TEST';

function sign(id, age = 0, key = token) {
  const fields = new URLSearchParams({auth_date:String(Math.floor(Date.now()/1000)-age), user:JSON.stringify({id})});
  const data = [...fields].map(([k,v])=>`${k}=${v}`).join('\n');
  const secret = createHmac('sha256','WebAppData').update(key).digest();
  fields.set('hash',createHmac('sha256',secret).update(data).digest('hex'));
  return `tma ${fields}`;
}

test('one client\'s broken account does not stop the gateway for the others; an admin error does', () => {
  const lines = [];
  const register = entry => { if (entry.uid === 902) throw Error('home must be mode 0700'); };
  assert.deepEqual([...registerAll([one, two, {...one, telegramId:789, disabled:true}], register, line => lines.push(line))], [456]);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /uid 902 .*0700/);
  assert.throws(() => registerAll([{...two, admin:true}], register), /0700/);
});

test('a worker that stopped reading its messages is reported instead of holding the polling loop', async () => {
  await assert.rejects(deliver({ send() {} }, {}, 20), error => error.stalled === true);
  await deliver({ send(_, done) { done(); } }, {}, 20);
  await assert.rejects(deliver({ send(_, done) { done(Error('closed')); } }, {}, 20), error => error.message === 'closed' && !error.stalled);
  const gateway = fs.readFileSync(new URL('../src/gateway/gateway.mjs', import.meta.url), 'utf8');
  assert.match(gateway, /await deliver\(worker\.child, .*user\.admin \? 0 : 10_000\)/);
  assert.match(gateway, /registerAll\(entries, registerUser\)/);
});

test('only scoped identity and profile settings enter worker and recovery environments', () => {
  const env = tenantEnv({...one,BOT_TOKEN:'secret',env:{HOME:two.home},admin:true},shared.AGY_SETUP_DOMAIN);
  for (const key of ['PROJECTS_DIR','CLAUDE_CONFIG_DIR','CODEX_HOME','TMPDIR','XDG_CONFIG_HOME','XDG_CACHE_HOME','AGY_WORKTREES_DIR']) {
    assert.ok(env[key].startsWith(one.home+'/'));
    assert.notEqual(env[key],tenantEnv(two)[key]);
  }
  for (const key of ['BOT_TOKEN','STT_API_KEY','FISH_API_KEY','AGY_ADMIN_MODE','AGY_ADMIN_ENV_FILE','TMA_PORT','TMA_URL','NODE_OPTIONS']) assert.ok(!(key in env));
  assert.equal(env.AGY_SETUP_URL,'https://shared.example.org');
  assert.equal(needsRecovery(one, (bin,args,opts) => {
    assert.equal(opts.uid,one.uid);
    assert.equal(opts.gid,one.gid);
    assert.deepEqual(opts.env,{HOME:one.home});
    return '1';
  }),true);
  assert.throws(()=>needsRecovery({...one,uid:0}));
  for (const chat_id of ['123',[123],{id:123},two.telegramId]) {
    assert.equal(authorizeWorkerRequest(one.telegramId,'sendMessage',{chat_id}),false);
  }
});

// No `run` stub: the real helper must be found and executed under an unprivileged identity.
test('the real recovery helper reports unfinished client jobs after a gateway restart', async t=>{
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'recovery-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  fs.chmodSync(root,0o755);
  // A copy, because an unprivileged uid may be unable to traverse to the checkout.
  for (const dir of ['src','scripts']) fs.cpSync(path.resolve(dir),path.join(root,dir),{recursive:true});
  const runtime = await import(pathToFileURL(path.join(root,'src/gateway/tenant-runtime.mjs')));
  const asRoot = process.getuid()===0;
  const user = {uid:asRoot ? 65534 : process.getuid(), gid:asRoot ? 65534 : process.getgid(), home:path.join(root,'home')};
  const dir = path.join(user.home,'.local/share/agy-bot');
  fs.mkdirSync(dir,{recursive:true});
  // Explicit modes: a restrictive umask would hide both the code and the state from that uid.
  for (const name of fs.readdirSync(root,{recursive:true})) {
    const entry = path.join(root,name);
    fs.chmodSync(entry,fs.statSync(entry).isDirectory() ? 0o755 : 0o644);
  }
  const file = path.join(dir,'state.json');
  for (const [state,expected] of [[{jobs:{a:{active:{chatId:1}}}},true],[{jobs:{a:{queued:[]}}},false]]) {
    fs.writeFileSync(file,JSON.stringify(state));
    fs.chmodSync(file,0o600);
    if (asRoot) fs.chownSync(file,user.uid,user.gid);
    assert.equal(runtime.needsRecovery(user),expected);
  }
});

test('registry refresh immediately revokes removed, disabled and changed tenants; no silent identity reuse', () => {
  for (const changes of [[],[{...one,disabled:true}],[{...one,home:'/elsewhere'}],[{...one,tmaPort:8123}]]) {
    const active = new Map([[one.telegramId,one]]);
    let records = [one,two];
    const monitor = monitorUsers({initial:[one],load:()=>records,revoke:id=>active.delete(id),register:u=>active.set(u.telegramId,u)});
    monitor.refresh();
    assert.equal(active.size,2);
    records = [...changes,two];
    monitor.refresh();
    assert.ok(monitor.blocked(one.telegramId));
    assert.deepEqual([...active.values()],[two]);
    records = [one,two];
    monitor.refresh();
    assert.equal(active.size,1);
  }
});

test('malformed registry suspends dispatch until a valid map is restored', () => {
  let bad = true;
  const active = new Set([123]);
  const monitor = monitorUsers({initial:[one],load:()=>{if (bad) throw Error(); return [one];},
    revoke:id=>active.delete(id), register:u=>active.add(u.telegramId)});
  assert.equal(monitor.refresh(),false);
  assert.equal(active.size,0);
  bad = false;
  assert.ok(monitor.refresh());
  assert.ok(active.has(123));
});

test('setup endpoint uniqueness includes the shared port, domain and disabled reservations', () => {
  assert.equal(setupEndpoints([one,two],shared).length,2);
  assert.equal(setupEndpoints([{...two,disabled:true}],shared).length,1);
  for (const patch of [{tmaDomain:'shared.example.org'}, {tmaPort:8991}]) {
    assert.throws(()=>setupEndpoints([{...two,...patch,disabled:true}],shared),/Conflicting/);
  }
  assert.throws(()=>setupEndpoints([one],{AGY_SETUP_PORT:'8991'}));
});

async function endpoint(t, params) {
  const server = createSetupServer({token,...params});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  return (auth,route='/api/setup',host=params.domain) => new Promise((resolve,reject) => {
    http.get({host:'127.0.0.1',port:server.address().port,path:route,headers:{Host:host,authorization:auth}},res=>{
      let body='';
      res.on('data',bytes=>body+=bytes);
      res.on('end',()=>resolve({code:res.statusCode,body}));
    }).on('error',reject);
  });
}

test('two signed Telegram accounts cannot cross endpoints; only rebuilt flags leave the gateway',async t=>{
  const users = new Map([[123,one],[456,two]]);
  const calls = [];
  const status = async user => {
    calls.push(user.telegramId);
    return {...readiness({agents:['codex'],selected:'codex',authenticated:true,projects:1}),
      env:{secret:'private'},voice:{fish:true},personal:true};
  };
  const [a,b] = await Promise.all(setupEndpoints([one,two],shared).map(route=>endpoint(t,{...route,lookup:id=>users.get(id),status})));
  assert.equal((await a('', '/')).code,200);
  for (const asset of ['/setup.js','/checklist.js','/i18n.js','/setup.css']) assert.equal((await a('',asset)).code,200,asset);   // checklist.js imports i18n.js
  for (const route of ['/api/state','/api/send','/api/setup?user=456','/app.js','/../gateway.mjs']) assert.equal((await a(sign(123),route)).code,404);
  for (const auth of ['',sign(456),sign(999),sign(123,901),sign(123,-60),sign(123,0,'other'),sign(123)+'&user=other']) {
    assert.equal((await a(auth)).code,401);
  }
  assert.equal((await b(sign(123))).code,401);
  assert.equal((await b(sign(456),'/api/setup',shared.AGY_SETUP_DOMAIN)).code,404);
  assert.deepEqual(calls,[]);
  const response = await a(sign(123));
  assert.equal(response.code,200);
  assert.doesNotMatch(response.body,/private|secret/);
  assert.equal(JSON.parse(response.body).voice.fish,false);
  assert.equal(JSON.parse(response.body).personal,false);
  assert.equal((await b(sign(456))).code,200);
  assert.deepEqual(calls,[123,456]);
  users.delete(123);
  assert.equal((await a(sign(123))).code,401);
});

test('revocation while awaiting a worker discards the in-flight response', async t=>{
  let user = one;
  const get = await endpoint(t,{domain:shared.AGY_SETUP_DOMAIN,lookup:()=>user,status:()=>{user=null;return {ready:true};}});
  assert.equal((await get(sign(123))).code,401);
});

test('IPC requests coalesce per child and ignore stale replies, exits and timeouts', async()=>{
  const child = new EventEmitter();
  let sent;
  child.send = msg => { sent = msg; };
  const status = requestStatus(child,1000);
  const p = status();
  assert.equal(p,status());
  child.emit('message',{type:'readiness',nonce:'wrong',status:42});
  child.emit('message',{...sent,status:1});
  assert.equal(await p,1);
  const next = status();
  child.emit('exit',1);
  await assert.rejects(next);
  await assert.rejects(requestStatus(child,10)());
  assert.equal(child.listenerCount('message'),0);
});

test('independent worker homes, projects, first-run /setup and readiness IPC', {timeout:10000}, async t=>{
  const clients = await Promise.all([one,two].map(async (user,i)=>{
    const home = fs.mkdtempSync(path.join(os.tmpdir(),'tenant-'));
    const env = tenantEnv({...user,home},user.tmaDomain || shared.AGY_SETUP_DOMAIN);
    fs.mkdirSync(env.PROJECTS_DIR,{mode:0o700});
    if (i) fs.mkdirSync(path.join(env.PROJECTS_DIR,'private-project'));
    const cli = path.join(home,'cli');
    fs.writeFileSync(cli,'#!/bin/sh\nexit 0\n',{mode:0o700});
    env.CODEX_BIN=cli;
    const child = spawn(process.execPath,[path.resolve('src/bot/bot.mjs')],{cwd:home,env,stdio:['ignore','ignore','pipe','ipc']});
    t.after(async()=>{
      if (child.exitCode===null && child.signalCode===null) {const exit = once(child,'exit');child.kill();await exit;}
      fs.rmSync(home,{recursive:true,force:true});
    });
    const status = requestStatus(child);
    const initial = await status();
    assert.equal(initial.projects,!!i);
    assert.equal(initial.authenticated,false);
    assert.ok(initial.cli.codex);
    const reply = once(child,'message');
    const id = user.telegramId;
    child.send({type:'update',update:{message:{from:{id},chat:{id,type:'private'},message_id:1,text:'/setup'}}});
    const [request] = await reply;
    assert.equal(request.payload.chat_id,id);
    assert.match(request.payload.text,/Codex.*Claude.*Antigravity/);
    assert.doesNotMatch(request.payload.text,/private-project|\/home\/|BOT_TOKEN/);
    assert.equal(request.payload.reply_markup.inline_keyboard[0][0].web_app.url,env.AGY_SETUP_URL);
    child.send({type:'response',id:request.id,result:{ok:true,result:{message_id:1}}});
    const file = path.join(home,'.local/share/agy-bot/state.json');
    assert.equal(fs.statSync(file).mode & 0o077,0);
    return {env,status};
  }));
  fs.mkdirSync(path.join(clients[0].env.PROJECTS_DIR,'demo'));
  assert.ok((await clients[0].status()).projects);
  assert.ok((await clients[1].status()).projects);
});
