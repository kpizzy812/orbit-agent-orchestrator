import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import path from 'node:path';
import { createReplay } from '../src/voice/voice-replay.mjs';
import { createTmaServer, validateInitData } from '../src/miniapp/tma-server.mjs';

const TOKEN = '123:TEST';
function sign(user, authDate = Math.floor(Date.now() / 1000), token = TOKEN) {
  const p = new URLSearchParams({ auth_date: String(authDate), user: JSON.stringify(user), query_id: 'q' });
  const check = [...p.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(token).digest();
  p.set('hash', createHmac('sha256', secret).update(check).digest('hex'));
  return p.toString();
}

test('validateInitData accepts a signed payload and rejects tampering/expiry', () => {
  assert.equal(validateInitData(sign({ id: 7 }), TOKEN).id, 7);
  assert.equal(validateInitData(sign({ id: 7 }, undefined, 'other'), TOKEN), null);
  assert.equal(validateInitData(sign({ id: 7 }).replace('%22id%22%3A7', '%22id%22%3A8'), TOKEN), null);
  assert.equal(validateInitData(sign({ id: 7 }, Math.floor(Date.now() / 1000) - 90000), TOKEN), null);
  assert.equal(validateInitData('', TOKEN), null);
});

test('server enforces owner auth, serves static files without traversal', async () => {
  const calls = [];
  const server = createTmaServer({
    botToken: TOKEN, ownerId: 7, webDir: path.resolve('src/miniapp/web'),
    api: { snapshot: () => ({ ok: 1 }), send: (t) => { calls.push(t); return { ok: true }; }, queueAction: (b) => ({ ok: true, got: b }) },
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal((await fetch(`${base}/api/state`)).status, 401);
    assert.equal((await fetch(`${base}/api/state`, { headers: { authorization: `tma ${sign({ id: 8 })}` } })).status, 401);
    const ok = await fetch(`${base}/api/state`, { headers: { authorization: `tma ${sign({ id: 7 })}` } });
    assert.deepEqual(await ok.json(), { ok: 1 });
    const empty = await fetch(`${base}/api/send`, { method: 'POST', headers: { authorization: `tma ${sign({ id: 7 })}` }, body: '{"text":" "}' });
    assert.equal(empty.status, 400);
    await fetch(`${base}/api/send`, { method: 'POST', headers: { authorization: `tma ${sign({ id: 7 })}` }, body: '{"text":"hi"}' });
    assert.deepEqual(calls, ['hi']);
    const qa = await fetch(`${base}/api/queue`, { method: 'POST', headers: { authorization: `tma ${sign({ id: 7 })}` }, body: '{"id":5,"action":"steer"}' });
    assert.deepEqual((await qa.json()).got, { id: 5, action: 'steer' });
    assert.equal((await fetch(`${base}/api/queue`, { method: 'POST', body: '{}' })).status, 401);
    assert.equal((await fetch(`${base}/`)).status, 200);
    assert.equal((await fetch(`${base}/app.css`)).headers.get('content-type'), 'text/css; charset=utf-8');
    assert.equal((await fetch(`${base}/..%2Ftma-server.mjs`)).status, 403);
    assert.equal((await fetch(`${base}/nope.js`)).status, 404);
  } finally { server.close(); }
});

test('external voice: single-use handoff, scoped responses and revocation', async t => {
  let generation = 'first';
  const server = createTmaServer({botToken:TOKEN,ownerId:7,webDir:path.resolve('src/miniapp/web'),api:{
    setSoulMode:mode=>({soulMode:mode}),
    voiceGeneration:()=>generation,
    talk:()=>({ok:true,turn:'11'}),
    orchestra:()=>({enabled:true,sessions:[{id:'secret'}],events:[
      {target:'orchestrator',turn:'11'}, {target:'orchestrator',turn:'12'}, {target:'other',turn:'11'}
    ]}),
  }});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  const request = (suffix, authorization, body) => fetch(`http://127.0.0.1:${server.address().port}/api/${suffix}`,{
    headers:{authorization},method:body?'POST':'GET',body:JSON.stringify(body),
  });
  const owner = `tma ${sign({id:7})}`;
  const {ticket} = await (await request('orchestra/ticket',owner,{})).json();
  const exchange = () => request('orchestra/exchange',`Ticket ${ticket}`,{});
  const auth = `Voice ${(await (await exchange()).json()).token}`;
  assert.equal((await exchange()).status,401);
  assert.equal((await request('state',auth)).status,401);
  assert.equal((await request('orchestra/mode',auth,{mode:'chill'})).status,401);
  assert.equal((await request('orchestra/mode',`tma ${sign({id:8})}`,{mode:'chill'})).status,401);
  assert.deepEqual(await (await request('orchestra/mode',owner,{mode:'chill'})).json(),{soulMode:'chill'});
  assert.equal((await request('orchestra/ticket',auth,{})).status,401);
  assert.equal((await request('orchestra',auth,{targets:['other']})).status,401);
  assert.deepEqual((await (await request('orchestra',auth)).json()).events,[]);
  assert.equal((await request('orchestra',auth,{targets:['orchestrator'],text:'voice'})).status,200);
  const view=await (await request('orchestra',auth)).json();
  assert.deepEqual(view.sessions,[]);
  assert.deepEqual(view.events,[{target:'orchestrator',turn:'11'}]);
  generation='second';
  assert.equal((await request('orchestra',auth)).status,401);
});


test('call lease is scoped to authenticated caller and explicit end uses the same key',async t=>{
  const starts=[],ends=[];
  const server=createTmaServer({botToken:TOKEN,ownerId:7,webDir:path.resolve('src/miniapp/web'),api:{
    talk:({callId})=>{starts.push(callId);return {ok:true};},endCall:id=>ends.push(id),
  }});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  const authTime=Math.floor(Date.now()/1000);
  const request=(suffix,user)=>fetch(`http://127.0.0.1:${server.address().port}/api/orchestra${suffix}`,{
    method:'POST',headers:{authorization:`tma ${sign({id:user},authTime)}`},
    body:JSON.stringify({callId:'00000000-0000-4000-8000-000000000001',text:'voice',targets:['orchestrator']})});
  await request('',7);
  assert.equal((await request('/end',8)).status,401);
  assert.deepEqual(ends,[]);
  await request('/end',7);
  assert.match(starts[0],/^[a-f0-9]{64}$/);
  assert.deepEqual(ends,starts);
});

test('replay requires signed owner data and isolates voices, secrets, cache and rate limit', async t => {
  const calls = [];
  const replay = createReplay({
    piper:{ speak(text, voice) { calls.push([text, voice]); return Buffer.from('wav'); } },
    fish(text) { calls.push([text, 'fish']); throw Error('private provider details'); },
  });
  const server = createTmaServer({botToken:TOKEN,ownerId:7,webDir:'src/miniapp/web',api:{replay}});
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(() => server.close());
  const auth = `tma ${sign({id:7})}`;
  const play = (text, voice='irina', authorization=auth) => fetch(`http://127.0.0.1:${server.address().port}/api/orchestra/replay`, {
    method:'POST', headers:{authorization,'content-type':'application/json'}, body:JSON.stringify({text,voice}),
  });
  for (const token of ['', 'tma invalid', 'Voice invalid', `tma ${sign({id:8})}`]) {
    assert.equal((await play('test','fish',token)).status,401);
  }
  assert.equal((await play('test','unknown')).status,400);
  assert.equal((await play('a'.repeat(1201))).status,400);
  assert.equal((await play('***')).status,400);
  assert.deepEqual(calls,[]);
  const response = await play('### **Hello**');
  assert.equal(response.headers.get('content-type'),'audio/wav');
  assert.match(response.headers.get('cache-control'), /no-store/);
  assert.equal(await response.text(),'wav');
  assert.equal((await play('Hello')).status,200);
  assert.equal((await play('Hello','dmitri')).status,200);
  const failed = await play('Hello','fish');
  assert.equal(failed.status,503);
  assert.doesNotMatch(await failed.text(),/private provider details/);
  assert.deepEqual(calls,[['Hello','irina'],['Hello','dmitri'],['Hello','fish']]);
  for (let i=7;i<24;i++) assert.equal((await play('Hello')).status,200);
  assert.equal((await play('Hello')).status,429);
  assert.equal(calls.length,3);
});

test('replay deduplicates pending synthesis and limits concurrent work', async () => {
  const done = Promise.withResolvers();
  let count = 0;
  const replay = createReplay({fish:() => { count++; return done.promise; }});
  const play = text => replay({text,voice:'fish'});
  const requests = [play('One'),play('One'),play('Two')];
  await assert.rejects(play('Three'), {status:429});
  done.resolve(Buffer.from('audio'));
  assert.equal((await Promise.all(requests)).length,3);
  assert.equal(count,2);
});
