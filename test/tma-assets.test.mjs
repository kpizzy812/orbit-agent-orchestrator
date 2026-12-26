import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { voiceLink } from '../src/voice/voice-link.mjs';
import { createTmaServer } from '../src/miniapp/tma-server.mjs';

function build(t, change = '') {
  const dir = mkdtempSync(path.join(tmpdir(), 'tma-static-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  for (const file of readdirSync('src/miniapp/web').filter(f=>/\.(html|css|js)$/.test(f))) {
    writeFileSync(path.join(dir,file), readFileSync(path.join('src/miniapp/web',file),'utf8') + (file === 'microphone.js' ? change : ''));
  }
  mkdirSync(path.join(dir,'locales'));
  for (const file of existsSync('src/miniapp/web/locales') ? readdirSync('src/miniapp/web/locales') : []) writeFileSync(path.join(dir,'locales',file), readFileSync(path.join('src/miniapp/web/locales',file),'utf8'));
  execFileSync('sh',[path.resolve('src/miniapp/web/build-assets.sh')],{cwd:dir});
  const [hash] = readdirSync(path.join(dir,'assets'));
  assert.match(hash,/^[a-f0-9]{64}$/);
  return {dir,hash};
}

test('all TMA entrypoints and nested modules share a content-addressed path',t=>{
  const {dir,hash} = build(t);
  assert.equal(build(t).hash,hash);
  assert.notEqual(build(t,'\n// nested change').hash,hash);
  const base = `assets/${hash}`;
  for (const entry of ['index.html','call.html']) {
    const html = readFileSync(path.join(dir,entry),'utf8');
    assert.equal(html,readFileSync(path.join(dir,base,entry),'utf8'));
    assert.ok(html.includes(`/${base}/app.css`));
    assert.ok(html.includes(`/${base}/${entry==='call.html'?'call':'app'}.js`));
  }
  for (const file of readdirSync(path.join(dir,base)).filter(f=>f.endsWith('.js'))) {
    const source = readFileSync(path.join(dir,base,file),'utf8');
    for (const [,specifier] of source.matchAll(/from ['"]([^'"]+)['"]/g)) {
      assert.equal(path.posix.dirname(path.posix.resolve('/',base,specifier)),`/${base}`);
      assert.ok(readFileSync(path.join(dir,base,specifier)).length);
    }
  }
});

test('voice deep link stays open during session refresh on narrow and wide layouts', {skip:!process.env.TMA_TEST_PLAYWRIGHT}, async t=>{
  const { chromium, devices } = await import(process.env.TMA_TEST_PLAYWRIGHT);
  const {dir} = build(t);
  const server = createTmaServer({webDir:dir,api:{},botToken:'test',ownerId:1});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  const browser = await chromium.launch({executablePath:process.env.TMA_TEST_CHROME});
  t.after(()=>browser.close());
  const launch = new URL(voiceLink({url:'https://example.invalid/',owner:1,chatId:1}).web_app.url);
  assert.equal(launch.searchParams.get('voice'),'1');
  for (const [query,width,delay] of [[launch.search.slice(1),390,0],['voice=1',390,350],['startapp=voice',1024,0],['tgWebAppStartParam=voice',1024,350]]) {
    const page = await browser.newPage(width === 390 && !delay ? devices['iPhone 13'] : {viewport:{width,height:800}});
    page.setDefaultTimeout(6000);
    await page.addInitScript(() => {
      window.messages = [];
      const track = window.micTrack = {stop(){ this.stopped = true; }};
      if (!navigator.mediaDevices) return; // about:blank between call pages
      navigator.mediaDevices.getUserMedia = async () => ({getTracks:()=>[track], getAudioTracks:()=>[track]});
      window.RTCPeerConnection = class {
        iceGatheringState = 'complete';
        addTransceiver() {}
        createDataChannel() {
          return window.channel = {send:data=>messages.push(JSON.parse(data)), close(){}};
        }
        async createOffer() { return {type:'offer',sdp:'test'}; }
        async setLocalDescription(desc) { this.localDescription = desc; }
        async setRemoteDescription() { channel.onopen(); }
        close() {}
      };
    });
    await page.route('https://telegram.org/**',r=>r.fulfill({contentType:'text/javascript',body:`window.Telegram={WebApp:{initData:'test',ready(){},expand(){},onEvent(){},BackButton:{onClick(){},show(){},hide(){}}}}`}));
    const session = {project:'demo',agent:'agy',id:'s',title:'Test',projectLabel:'Demo',agentShort:'agy'};
    const turns = [];
    let failUpload = true;
    await page.route('**/api/**',async r=>{
      if (r.request().url().endsWith('/attach')) {
        if (failUpload) { failUpload = false; return r.fulfill({status:429,json:{error:'Upload failed'}}); }
        return r.fulfill({json:{id:'file-id'}});
      }
      if (r.request().url().endsWith('/orchestra') && r.request().method()==='POST') {
        turns.push(r.request().postDataJSON());
        return r.fulfill({json:{ok:true,event:{target:'orchestrator',turn:'test-header',done:true,text:'🎤 How are you?\n**All** *done*.'}}});
      }
      if (r.request().url().endsWith('/rtc')) return r.fulfill({json:{type:'answer',sdp:'test'}});
      if (r.request().url().endsWith('/sessions')) await new Promise(resolve=>setTimeout(resolve,delay));
      await r.fulfill({json:{ok:true,sessions:[session],current:{...session,conv:'s'},enabled:true,rtc:true,fish:!delay,fishStreet:!delay,serverSpeech:true,token:'test',events:[]}});
    });
    await page.goto(`http://127.0.0.1:${server.address().port}/?${query}`);
    await page.waitForSelector('#sheet.on .voice');
    await page.waitForSelector('#sessions .srow',{state:'attached'}); // Sessions is not the default tab
    assert.equal(await page.locator('#sheet.on .voice .participants select').inputValue(),'orchestrator');
    assert.ok(await page.locator('#sheet.on .voice .toggle').isVisible());
    async function checkLayout(screen) {
      const settings = page.locator('.voice-settings');
      assert.equal(await settings.isVisible(),false);
      await page.waitForFunction(()=>document.querySelector('.voice .radio')?.hidden === false);
      assert.equal(await page.isVisible('.fish-notice'), !delay);
      const ratio=await page.locator('.voice .transcript').evaluate(el=>el.clientHeight/window.innerHeight);
      assert.ok(ratio>=.70, `${screen}: ${ratio}`);
      t.diagnostic(`${screen} ${width}px: ${(ratio*100).toFixed(1)}% chat`);
      await page.click('.settings-toggle');
      assert.ok(await settings.isVisible());
      assert.equal(await page.inputValue('.silence-ms'),screen === 'Browser' ? '2200' : '1500');
      assert.equal(await page.inputValue('.neural'), delay ? 'dmitri' : screen === 'Browser' ? 'fish-street' : 'fish');
      assert.equal(await page.locator('.neural option[value="fish"]').count(), delay ? 0 : 1);
      assert.equal(await page.locator('.neural option[value="fish-street"]').count(), delay ? 0 : 1);
      if (!delay) assert.match(await page.textContent('.provider'), /sent to Fish Audio.*local Piper/);
      assert.ok(await page.isChecked('.radio input'));
      assert.ok(await page.isVisible('.radio input'));
      await page.click('.settings-done');
      assert.equal(await settings.isVisible(),false);
    }
    await checkLayout('TMA');
    if (!delay) {
      await page.click('.voice .toggle');
      await page.waitForFunction(()=>messages.length > 0);
      await page.click('.settings-toggle');
      for (const silenceMs of [900,1500,2200]) {
        await page.selectOption('.silence-ms',String(silenceMs));
        assert.deepEqual(await page.evaluate(()=>messages.at(-1)),{type:'vad',silenceMs});
      }
      await page.selectOption('.neural','fish-street');
      await page.click('.settings-done');
      assert.ok(await page.isVisible('.fish-notice'));
      assert.equal(await page.evaluate(()=>messages.at(-1).voice),'fish-street');
      assert.equal(await page.evaluate(()=>JSON.parse(localStorage['voice.playback']).neural),'fish-street');
      const mute = page.locator('.voice .controls .mute');
      for (const muted of [true,false]) {
        if (width === 390) await mute.tap(); else await mute.click();
        assert.equal(await mute.getAttribute('aria-pressed'),String(muted));
        assert.equal(await page.isVisible('.mute-badge'),muted);
        assert.deepEqual(await page.evaluate(()=>[micTrack.enabled,!!micTrack.stopped,messages.at(-1)]),[!muted,false,{type:'mute',muted}]);
        await page.evaluate(text=>channel.onmessage({data:JSON.stringify({type:'transcript',text})}),muted ? 'Do not send' : 'Uh...');
        assert.equal(await page.locator('.voice .outgoing').count(),0);
        if (muted && process.env.TMA_SCREENSHOTS) await page.screenshot({path:path.join(process.env.TMA_SCREENSHOTS,`mute-${width}.png`),scale:'css'});
      }
      const choose = async () => {
        const picker = page.waitForEvent('filechooser');
        await page.click('.call-attach');
        await (await picker).setFiles({name:'notes.txt',mimeType:'text/plain',buffer:Buffer.from('test')});
      };
      await choose();
      await page.click('.call-files .att.error .att-meta'); // retry
      await page.click('.call-files .att.ready .att-x');
      await page.waitForSelector('.call-files',{state:'hidden'});
      await choose();
      await page.waitForSelector('.call-files .att.ready');
      assert.deepEqual(await page.evaluate(()=>[micTrack.enabled,!!micTrack.stopped]),[true,false]);
      for (const text of ['Check the file','Explain the second line']) {
        const posted = page.waitForResponse(r=>r.url().endsWith('/orchestra') && r.request().method()==='POST');
        await page.evaluate(text=>channel.onmessage({data:JSON.stringify({type:'transcript',text})}),text);
        await posted;
        await page.waitForFunction(text=>Array.from(document.querySelectorAll('.outgoing')).some(el=>el.textContent.includes(text)),text);
      }
      await page.waitForSelector('.call-files',{state:'hidden'});
      assert.deepEqual(turns.map(turn=>turn.attachments),[['file-id'],[]]);
      assert.ok(turns[0].callId && turns[0].callId === turns[1].callId);
      await page.click('.voice .stop');
      await page.evaluate(()=>{ messages.length=0; });
    }
    if (width === 390 && !delay) {
      await page.fill('.voice form input','Test');
      await page.click('.voice form button');
      await page.waitForSelector('.voice .transcript > div:not(.outgoing)');
      const answer=await page.textContent('.voice .transcript > div:not(.outgoing)');
      assert.match(answer,/All done\./);
      assert.doesNotMatch(answer,/🎤|How are you|\*/);
      await page.click('.voice .toggle');
      await page.waitForFunction(()=>messages.length > 0);
      assert.deepEqual(await page.evaluate(()=>messages[0]), {type:'barge',enabled:true});
      assert.deepEqual(await page.evaluate(()=>messages[1]), {type:'vad',silenceMs:2200});
      async function checkPhase(root, phase, label) {
        await page.evaluate(phase=>channel.onmessage({data:JSON.stringify({type:'phase',phase})}),phase);
        const state = page.locator(`${root} .state`);
        assert.equal(await state.textContent(),label);
        assert.equal(await state.evaluate(el=>getComputedStyle(el,'::before').animationName),'voice-pulse');
      }
      await checkPhase('#sheet','recognizing','Recognizing…');
      await checkPhase('#sheet','thinking','Thinking…');
      await page.click('.voice .collapse');
      await page.waitForSelector('.voice-mini');
      assert.equal(await page.textContent('.voice-mini .state'),'Thinking…');
      await checkPhase('.voice-mini','synthesizing','Synthesizing…');
      await checkPhase('.voice-mini','speaking','Speaking…');
      await page.evaluate(()=>channel.onmessage({data:JSON.stringify({type:'speaking'})}));
      assert.equal(await page.textContent('.voice-mini .state'),'Paused…');
      await checkPhase('.voice-mini','speaking','Speaking…');
      assert.equal(await page.evaluate(()=>messages.some(m=>m.type==='interrupt')),false);
      await page.click('.voice-mini .open');
      await page.evaluate(()=>{
        for (const event of [{type:'phase',phase:'thinking'},{type:'transcript',text:'Question'},{type:'phase',phase:'listening'}]) {
          channel.onmessage({data:JSON.stringify(event)});
        }
      });
      assert.equal(await page.textContent('#sheet .voice .state'),'Thinking…');
      assert.equal(await page.evaluate(()=>messages.filter(m=>m.type==='interrupt').length),1);
      await page.click('#sheet .interrupt');
      assert.equal(await page.textContent('#sheet .voice .state'),'Listening…');
      assert.equal(await page.evaluate(()=>messages.filter(m=>m.type==='interrupt').length),2);
      await page.click('#sheet .voice .stop');
    }
    if (!delay) {
      const base = `http://127.0.0.1:${server.address().port}/call.html#${'a'.repeat(43)}`;
      await page.goto(base);
      await page.waitForSelector('#call .transcript');
      await checkLayout('Browser');
      await page.click('.settings-toggle');
      await page.selectOption('.neural', 'irina');
      await page.selectOption('.speed', '1.25');
      assert.equal(await page.isVisible('.fish-notice'), false);
      await page.uncheck('.radio input');
      // Changing only the fragment does not reload the call page.
      await page.goto('about:blank');
      await page.goto(base);
      await page.waitForSelector('#call .settings-toggle');
      await page.click('.settings-toggle');
      await page.waitForSelector('.radio input');
      assert.equal(await page.isChecked('.radio input'),false);
      assert.equal(await page.inputValue('.neural'), 'irina');
      assert.equal(await page.inputValue('.speed'), '1.25');
      await page.selectOption('.neural', 'fish');
      assert.ok(await page.isVisible('.fish-notice'));
    }
    await page.close();
  }
});

test('call volume changes live audio, survives reopening and fits small screens', {skip:!process.env.TMA_TEST_PLAYWRIGHT}, async t => {
  const { chromium } = await import(process.env.TMA_TEST_PLAYWRIGHT);
  const server = createTmaServer({webDir:'src/miniapp/web',api:{},botToken:'test',ownerId:1});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  const browser = await chromium.launch({executablePath:process.env.TMA_TEST_CHROME});
  t.after(()=>browser.close());
  const page = await browser.newPage({locale:'ru-RU', isMobile:true, hasTouch:true});
  page.setDefaultTimeout(5000);
  await page.route('**/api/**', r=>r.fulfill({ json:{ token:'test', enabled:true, events:[], sessions:[] } }));
  const url = `http://127.0.0.1:${server.address().port}/call.html#${'a'.repeat(43)}`;
  await page.goto(url);
  await page.click('.voice-choice');
  const slider = page.locator('.sound-level input');
  assert.equal(await slider.inputValue(), '100');
  await slider.press('ArrowRight');
  assert.equal(await slider.inputValue(), '101');
  await page.selectOption('.quick-speed', '1.25');
  assert.equal(await page.inputValue('.speed'), '1.25');
  for (const [width,height] of [[320,568],[360,640],[390,844]]) {
    await page.setViewportSize({width,height});
    for (const selector of ['.voice-choice','.call-attach','.sound-level input','.quick-speed','.silence-output','.voice form button']) {
      const box = await page.locator(selector).boundingBox();
      assert.ok(box && box.x >= 0 && box.x + box.width <= width && box.y + box.height <= height, `${width}: ${selector}`);
    }
  }
  // Feed a real MediaStream into the same renderer as both RTC clients. Meter
  // the graph at the speaker, not the slider, the element volume or a mock gain.
  await page.evaluate(async () => {
    const { remoteVoice } = await import('/volume.js');
    const producer = new AudioContext();
    const stream = producer.createMediaStreamDestination();
    const tone = producer.createOscillator(), amp = producer.createGain();
    amp.gain.value = .2;
    tone.connect(amp).connect(stream);
    tone.start();
    const output = new AudioContext();
    const meter = output.createAnalyser();
    meter.connect(output.destination);
    const connect = AudioNode.prototype.connect;
    AudioNode.prototype.connect = function (node, ...ports) {
      return connect.call(this, node === output.destination ? meter : node, ...ports);
    };
    const audio = new Audio();
    const renderer = remoteVoice({document, Audio:class {constructor(){return audio;}}, AudioContext:class {constructor(){return output;}}});
    await renderer.play(stream.stream);
    window.probe = { connect, output, amp, audio, renderer, producer, peak() {
      const data = new Float32Array(meter.fftSize);
      meter.getFloatTimeDomainData(data);
      return Math.max(...data.map(Math.abs));
    } };
  });
  for (const [value, expected] of [[100,.2],[50,.1],[0,0],[150,.3]]) {
    await slider.fill(String(value));
    await page.waitForFunction(expected => Math.abs(probe.peak() - expected) < .0001, expected);
    t.diagnostic(`${value}%: peak ${await page.evaluate(()=>probe.peak())}`);
  }
  await page.evaluate(()=>{ probe.amp.gain.value = 1; });
  await page.waitForFunction(()=>probe.peak() > .95);
  await page.waitForFunction(()=>probe.peak() > .999);
  assert.ok(await page.evaluate(()=>probe.peak() < 1 && probe.audio.muted));
  t.diagnostic(`150% on full-scale input: peak ${await page.evaluate(()=>probe.peak())}`);
  await page.evaluate(()=>probe.output.suspend());
  await page.waitForFunction(()=>probe.output.state === 'running' && probe.audio.muted && probe.peak() > .95);
  await page.click('.silence-output');
  await page.waitForFunction(()=>probe.peak() === 0);
  await page.click('.silence-output');
  assert.equal(await slider.inputValue(),'150');
  await slider.press('Escape');
  assert.equal(await slider.isVisible(),false);
  await page.evaluate(()=>{ AudioNode.prototype.connect = probe.connect; probe.renderer.close(); return probe.producer.close(); });
  await page.goto('about:blank');
  await page.goto(url);
  await page.click('.voice-choice');
  assert.equal(await slider.inputValue(),'150');
});

test('fullscreen: the top row controls exist, hide the header duplicates only in fullscreen and keep a windowed fallback', () => {
  const web = new URL('../src/miniapp/web/', import.meta.url);
  const html = readFileSync(new URL('index.html', web), 'utf8');
  const css = readFileSync(new URL('app.css', web), 'utf8');
  const app = readFileSync(new URL('app.js', web), 'utf8');
  for (const id of ['fs-bar', 'fs-theme', 'fs-voice', 'fs-new']) assert.match(html, new RegExp(`id="${id}"`));
  assert.doesNotMatch(html, /id="fs-bar"[^>]*hidden/); // `hidden` would beat the stylesheet
  assert.match(css, /body\.fs #fs-bar\s*\{\s*display:flex/);
  assert.match(css, /body\.fs #theme[^{]*#btn-new\s*\{\s*display:none/);
  assert.match(css, /@media \(min-width:301px\)/); // very small screens keep the normal header
  assert.match(app, /isVersionAtLeast\?\.\('8\.0'\)/); // unsupported clients never get the fullscreen layout
  for (const event of ['fullscreenChanged', 'fullscreenFailed', 'safeAreaChanged', 'contentSafeAreaChanged']) assert.ok(app.includes(event), event);
});

test('fullscreen: stale isFullscreen is not trusted, the request is repeated and the outcome stays diagnosable', () => {
  const app = readFileSync(new URL('../src/miniapp/web/app.js', import.meta.url), 'utf8');
  assert.doesNotMatch(app, /supported && !voiceEntry\(\) && !tg\.isFullscreen/); // a restored flag must not skip the request
  assert.match(app, /supported && confirmed && tg\.isFullscreen/); // layout only after the client confirmed
  assert.match(app, /error === 'ALREADY_FULLSCREEN'/);
  assert.match(app, /setTimeout\(\(\) => \{ if \(!answered\) request\(\); \}, 600\)/);
  assert.match(app, /addEventListener\('pointerup', gesture/);
  assert.match(app, /dataset\.fs = state/);
});
