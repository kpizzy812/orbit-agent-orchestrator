import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { join } from 'node:path';
import { createOrchestra } from '../src/orchestra/orchestra.mjs';
import { createTmaServer } from '../src/miniapp/tma-server.mjs';

function profile(owner) {
  let saved;
  const start = (state = {onboarding:{step:'done'}}) => createOrchestra({
    owner, state, sessions:()=>[], agents:()=>['agy'], projects:()=>['demo'],
    memory:{context:()=>'', tool:()=>({items:[]})},
    save:()=>{ saved = JSON.stringify(state); },
  });
  const bus = start();
  bus.configure({chatId:owner,threadId:1,agent:'agy'});
  return {bus, restart:()=>start(JSON.parse(saved)), state:()=>JSON.parse(saved).orchestra};
}

async function checkTurns(bus, generation, mode) {
  const expected = mode === 'work' ? /Mode: Cofounder/ : /Mode: Chill/;
  const leader = {leader:true,generation};
  assert.match(bus.context({orchestra:leader},'What is new?'),expected);
  assert.match(bus.voiceContext('What is new?'),expected);
  assert.match(bus.context({orchestra:{...leader,shortcutId:'siri'}},'What is new?'),expected);
  assert.equal(await bus.tool(leader,{action:'approval'}),null);
  await assert.rejects(bus.tool({generation,convId:'worker'},{action:'delegate',project:'demo',text:'test'}),/Delegation is only possible from the orchestrator/);
}

test('changing style leaves authority and the other owner unchanged', async () => {
  const first = profile(1), other = profile(2);
  const original = first.state(), isolated = other.state();
  for (const mode of ['work','chill','work']) {
    first.bus.setSoulMode(mode);
    assert.deepEqual(first.state(),{...original,soulMode:mode});
    await checkTurns(first.bus,original.generation,mode);
    await checkTurns(other.bus,isolated.generation,'work');
    assert.deepEqual(other.state(),isolated);
  }
});

test('Orbit style selector updates the next turns and survives reopening in a fresh browser context', {
  skip:!process.env.TMA_TEST_PLAYWRIGHT,
}, async t => {
  const { chromium } = await import(process.env.TMA_TEST_PLAYWRIGHT);
  const owner = profile(1);
  let bus = owner.bus;
  const server = createTmaServer({botToken:'test',ownerId:1,webDir:join(import.meta.dirname,'../tma'),api:{
    sessions:()=>({sessions:[],orchestrator:true}), orchestra:()=>bus.snapshot(),
    setSoulMode:mode=>bus.setSoulMode(mode),
    voiceStream:{subscribe(_req,res){ res.writeHead(200,{'content-type':'text/event-stream'}); res.write(': open\n\n'); }},
  }});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  const origin = `http://127.0.0.1:${server.address().port}`;
  const params = new URLSearchParams({auth_date:String(Math.floor(Date.now()/1000)),user:'{"id":1}'});
  const key = createHmac('sha256','WebAppData').update('test').digest();
  params.set('hash',createHmac('sha256',key).update([...params].map(pair=>pair.join('=')).join('\n')).digest('hex'));
  const browser = await chromium.launch({executablePath:process.env.TMA_TEST_CHROME});
  t.after(()=>browser.close());
  const generation = owner.state().generation;
  for (const [current,next,label] of [['work','chill','Chill'],['chill','work','Cofounder']]) {
    const page = await browser.newPage({viewport:{width:390,height:844},hasTouch:true});
    page.setDefaultTimeout(5000);
    await page.route('**/*',route=>{
      const url = new URL(route.request().url());
      if (url.origin === origin) return route.continue();
      if (url.hostname !== 'telegram.org') return route.abort();
      return route.fulfill({contentType:'text/javascript',body:`window.Telegram={WebApp:{initData:'${params}',ready(){},expand(){},onEvent(){},BackButton:{onClick(){},show(){},hide(){}}}}`});
    });
    await page.goto(origin);
    await page.tap('#hub');
    await page.tap('.settings-toggle');
    const select = page.locator('.soul-mode');
    await select.waitFor({state:'visible'});
    assert.equal(await select.inputValue(),current);
    await select.selectOption({label});
    await page.getByText('Saved',{exact:true}).waitFor();
    assert.equal(await select.inputValue(),next);
    await checkTurns(bus,generation,next);
    await page.close();
    bus = owner.restart();
    assert.equal(bus.snapshot().soulMode,next);
  }
});
