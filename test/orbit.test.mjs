import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { join } from 'node:path';
import { createTmaServer } from '../src/miniapp/tma-server.mjs';
import { createReplay } from '../src/voice/voice-replay.mjs';
import { createShortcutTts } from '../src/voice/jarvis-tts.mjs';

// Real WebView bundle, owner authentication and playback. Stub Telegram and
// the call peer; the isolated media suite exercises actual ICE and RTP.
test('Orbit navigation, themes, phases and per-message Piper replay in Chromium', {
  skip:!process.env.TMA_TEST_PLAYWRIGHT || !process.env.RTC_PIPER_DIR,
}, async t => {
  const { chromium } = await import(process.env.TMA_TEST_PLAYWRIGHT);
  const piper = createShortcutTts({ python:process.env.RTC_PYTHON, espeak:process.env.RTC_ESPEAK, piperDir:process.env.RTC_PIPER_DIR });
  assert.ok(piper);
  t.after(() => piper.shutdown());
  const sessions = [
    ['studio','Studio','Mixing the new track'], ['orbit','Orbit','Voice interface'],
    ['web','Website','Release page'], ['studio','Studio','Album cover'],
    ['web','Website','Mobile layout'], ['orbit','Orbit','Notification handling'],
  ].map(([project,projectLabel,title],i) => ({ project,projectLabel,title,id:`s${i}`, agent:'agy', agentShort:'Agy',
    updatedAt:Date.now()-i*1_200_000, running:!i, runningSince:Date.now()-154_000, action:'Checking the tracks' }));
  const entries = [{role:'user',text:'How is the release going?'},{role:'assistant',text:'**Done.** The premiere date still needs to be agreed.'}];
  const calls = [];
  const replay = createReplay({piper});
  const api = {
    sessions:() => ({ sessions, orchestrator:true }), select:() => ({ branch:'main' }),
    transcript:convId => ({ convId, entries, total:entries.length }),
    orchestra:() => ({ enabled:true, sessions, events:[], rtc:true }),
    voiceGeneration:() => 1, rtc:{offer:() => ({type:'answer',sdp:'test'}), close(){}},
    voiceStream:{subscribe(_req,res) { res.writeHead(200,{'content-type':'text/event-stream'}); res.write(': open\n\n'); }},
    talk:({requestId,text}) => ({ok:true,event:{ target:'orchestrator', turn:text, requestId, done:true,
      text:text.includes('projects') ? 'Mastering is in progress. The release page is ready, you can preview it.' : 'Okay. I will let you know when the final mix is ready.' }}),
    replay:body => { calls.push(body); return replay(body); },
  };
  const server = createTmaServer({botToken:'test',ownerId:1,webDir:'src/miniapp/web',api});
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(() => server.close());
  const params = new URLSearchParams({auth_date:String(Math.floor(Date.now()/1000)),user:'{"id":1}'});
  const key = createHmac('sha256','WebAppData').update('test').digest();
  params.set('hash',createHmac('sha256',key).update([...params].map(pair=>pair.join('=')).join('\n')).digest('hex'));
  const browser = await chromium.launch({executablePath:process.env.TMA_TEST_CHROME});
  t.after(() => browser.close());
  for (const [width,height] of [[420,780],[390,844]]) {
    const page = await browser.newPage({viewport:{width,height},hasTouch:width===390,isMobile:width===390});
    const errors = [];
    page.setDefaultTimeout(8000);
    page.on('pageerror', e => errors.push(e.message));
    page.on('console', m => { if (m.type()==='error') errors.push(m.text()); });
    await page.route('https://telegram.org/**', r => r.fulfill({ contentType:'text/javascript',body:`window.Telegram={WebApp:{initData:'${params}',ready(){},expand(){},onEvent(){},BackButton:{onClick(){},show(){},hide(){}}}}` }));
    await page.addInitScript(() => {
      window.track = {stop(){}};
      navigator.mediaDevices.getUserMedia = async () => ({ getTracks:()=>[track], getAudioTracks:()=>[track] });
      window.RTCPeerConnection = class {
        iceGatheringState = 'complete';
        addTransceiver() {}
        createDataChannel() { return window.channel = {send(){}, close(){}}; }
        async createOffer() { return {type:'offer',sdp:'test'}; }
        async setLocalDescription(desc) { this.localDescription = desc; }
        async setRemoteDescription() { channel.onopen(); }
        close() {}
      };
    });
    const capture = async name => {
      const dir = process.env.ORBIT_PREVIEW_DIR;
      if (dir) await page.screenshot({path:join(dir,`orbit-redesign-${name}.png`)});
    };
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await page.waitForSelector('.srow');
    assert.match(await page.innerText('#hub'), /Orchestrator/);
    const pinned = await page.locator('#hub').boundingBox();
    await page.evaluate(() => { document.getElementById('list-scroll').scrollTop = 90; });
    assert.deepEqual(await page.locator('#hub').boundingBox(), pinned);
    await page.evaluate(() => { document.getElementById('list-scroll').scrollTop = 0; });
    await capture(`sessions-${width}`);
    await page.click('#theme');
    assert.equal(await page.getAttribute('html','data-theme'),'light');
    await page.waitForFunction(()=>getComputedStyle(document.querySelector('.srow:not(.running)')).backgroundColor === 'rgb(255, 255, 255)');
    await capture(`light-${width}`);
    await page.click('#theme');
    await page.click('#hub');
    await page.waitForSelector('.voice.leader .toggle:enabled');
    await page.click('.collapse');
    await page.click('.srow:not(.running)');
    await page.waitForSelector('.msg.ai .replay');
    await page.click('.msg.user .replay');
    await page.waitForSelector('.msg.user [data-state=playing]');
    assert.equal(calls.at(-1).text,entries[0].text);
    await capture(`chat-${width}`);
    await page.click('.msg.ai .replay');
    await page.waitForSelector('.msg.ai [data-state=playing]');
    assert.equal(await page.getAttribute('.msg.user .replay','aria-label'),'Listen again');
    await page.click('.msg.ai .replay');
    await page.click('#home');
    await page.waitForSelector('.voice.leader .toggle:enabled');
    await page.click('.settings-toggle');
    await page.selectOption('.neural','irina');
    await page.click('.settings-done');
    await page.click('.toggle');
    await page.waitForSelector('.voice.listening [data-phase=listening]');
    await page.evaluate(() => { track.muted = true; track.onmute(); });
    assert.equal(await page.locator('.voice.listening').count(),0);
    assert.match(await page.textContent('.voice .state'),/paused/);
    await page.evaluate(() => { track.muted = false; track.onunmute(); });
    await page.waitForSelector('.voice.listening [data-phase=listening]');
    await page.click('.controls .mute');
    assert.equal(await page.evaluate(()=>track.enabled),false);
    assert.equal(await page.textContent('.voice .state'),'Microphone is off');
    await page.click('.controls .mute');
    assert.equal(await page.evaluate(()=>track.enabled),true);
    for (const message of ['What is up with the projects?', 'Let me know when they finish.']) {
      await page.fill('.voice form input',message);
      await page.click('.voice form button');
      await page.waitForFunction(n => document.querySelectorAll('.transcript .replay').length === n, message.includes('projects') ? 2 : 4);
    }
    for (const phase of ['recognizing','thinking','synthesizing','speaking']) {
      await page.evaluate(phase => channel.onmessage({data:JSON.stringify({type:'phase',phase})}),phase);
      assert.equal(await page.getAttribute('.visual .state','data-phase'),phase);
      assert.ok(await page.locator('.visual .orb').evaluate(el=>el.getAnimations({subtree:true}).length >= 2));
    }
    await page.check('.no-barge input');
    await page.evaluate(() => Promise.all([...document.querySelectorAll('.transcript > div')].flatMap(el=>el.getAnimations().map(a=>a.finished))));
    await capture(width===390 ? 'preview' : `desktop-${width}`);
    await page.click('.transcript .outgoing .replay');
    await page.waitForSelector('.transcript [data-state=playing]');
    assert.deepEqual(calls.at(-1),{voice:'irina',text:'What is up with the projects?'});
    assert.equal(await page.evaluate(()=>track.enabled),false);
    await page.click('.transcript [aria-label="Stop"]');
    assert.equal(await page.evaluate(()=>track.enabled),true);
    await page.click('.transcript > div:last-child .replay');
    await page.waitForSelector('.transcript [data-state=playing]');
    await capture(`replay-${width}`);
    await page.click('.controls .stop');
    assert.equal(await page.locator('.replay[data-state=playing]').count(),0);
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),width);
    await page.click('.collapse');
    await page.click('#voice-new');
    await page.waitForSelector('.voice:not(.leader) .toggle:enabled');
    await page.click('.home');
    await page.waitForSelector('.voice.leader .toggle:enabled');
    assert.equal(await page.inputValue('.participants select'),'orchestrator');
    assert.deepEqual(errors,[]);
    await page.close();
  }
});
