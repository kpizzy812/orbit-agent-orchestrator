import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatMarkdownToHtml as fmt } from '../src/bot/telegram-format.mjs';
import { preparePost, approvedPost, validatePost, richForm, channelAssistantPost } from '../src/bot/telegram-post.mjs';
import { connectOrchestra } from '../src/orchestra/orchestra-bot.mjs';

const channel='@demo_channel';
const text='<b>News</b> <i>team</i>\n<blockquote expandable>Text &amp; link</blockquote>\n<a href="https://example.org">More</a>';

test('Telegram formatting groups quotes, preserves code, links, literal URLs and list markers',()=>{
  assert.equal(fmt('> **One**\n> *Two*\n~~Three~~\n> 4 & 5'),'<blockquote><b>One</b>\n<i>Two</i></blockquote>\n<s>Three</s>\n<blockquote>4 &amp; 5</blockquote>');
  assert.equal(fmt('```js\n> *x* ~~y~~\n```\n`*z*`'),'<pre><code>&gt; *x* ~~y~~</code></pre>\n<code>*z*</code>');
  assert.equal(fmt('[Site](https://a.org/*x*/~~y~~?a=1&b=2) https://b.org/*z*'),'<a href="https://a.org/*x*/~~y~~?a=1&amp;b=2">Site</a> https://b.org/*z*');
  assert.equal(fmt('* list\n*i* <b>'),'* list\n<i>i</i> &lt;b&gt;');
});

function setup(t, config={channel,canPublish:true}) {
  const root=mkdtempSync(join(tmpdir(),'post-'));
  mkdirSync(join(root,'demo'));
  const photo=join(root,'demo','banner.png');
  writeFileSync(photo,Buffer.from('89504e470d0a1a0a','hex'));
  const state={onboarding:{step:'done'},contexts:{},jobs:{},history:{}};
  const owner=123, ctx={chatId:owner,threadId:0,agentId:'agy'};
  const drafts=[],published=[],cards=[];
  const posts={preview:(args,route)=>preparePost(args,{owner,route,root,dir:root,...config,
    send:async(method,body)=>{drafts.push({method,body});return {message_id:4};},
  }),publish:async a=>{published.push(approvedPost(a,owner,state.orchestra.generation,root,config.channel));return {message_id:101};}};
  const api=connectOrchestra({state,owner,dir:root,save(){},posts,
    registry:{list:()=>[{id:'agy',resolvedBin:true}]},tgSend:async(chat,thread,body,extra)=>{cards.push({body,...extra});return {message_id:6};},
    enqueueTask:()=>assert.fail('posts never launch a CLI'),stopJob(){},listProjects:()=>[]});
  t.after(()=>{api.close();rmSync(root,{recursive:true,force:true});});
  api.configure({chatId:owner,threadId:0,agent:'agy'});
  const tool=(args={},overrides={})=>api.tool({leader:true,generation:state.orchestra.generation,...overrides},{action:'publish_post',text,...args});
  const click=(yes=true,actor=owner)=>api.callback(ctx,cards.at(-1).reply_markup.inline_keyboard[0][yes?0:1].callback_data,()=>{},actor,6);
  return {tool,click,state,drafts,published,cards,photo,root,api};
}

test('preview is clean, private and never posts; channel requires fresh owner decision',async t=>{
  const {tool,click,drafts,published,cards,state}=setup(t);
  for(const args of [{},{mode:'preview',channel}]) assert.equal((await tool(args)).status,'preview');
  assert.equal(cards.length,0);
  assert.deepEqual(drafts[0],{method:'sendRichMessage',body:{chat_id:123,rich_message:{html:text}}});
  assert.equal((await tool({channel})).status,'pending');
  assert.ok(cards[0].body.includes(channel));
  assert.throws(()=>approvedPost(state.orchestra.approvals[0],123,state.orchestra.generation,undefined,channel),/approval/);
  await click(true,456);
  await click(false);
  await click(true);
  assert.equal(published.length,0);
  await tool({mode:'channel',channel});
  await Promise.all([click(),click()]);
  assert.equal(published.length,1);
  assert.deepEqual(published[0].body,{...drafts[0].body,chat_id:channel});
  assert.equal(state.orchestra.approvals.at(-1).status,'published');
});

test('missing or malformed channel configuration disables publication, not previews',async t=>{
  const config={channel:'',canPublish:true};
  const {tool,drafts,cards,published}=setup(t,config);
  for (const value of ['', '  ', 'not-a-channel', '@one_channel,@another']) {
    config.channel=value;
    await assert.rejects(tool({channel}),/TELEGRAM_POST_CHANNEL/);
    await assert.rejects(tool({mode:'channel'}),/TELEGRAM_POST_CHANNEL/);
    assert.equal((await tool({mode:'preview',channel})).status,'preview');
  }
  config.channel=channel;
  config.canPublish=false;
  await assert.rejects(tool({channel}),/administrator/);
  assert.equal((await tool()).status,'preview');
  assert.deepEqual(drafts.map(d=>d.body.chat_id),[123,123,123,123,123]);
  assert.deepEqual([cards.length,published.length],[0,0]);
});

test('current channel must still match the approved destination at send time',async t=>{
  const config={channel,canPublish:true};
  const {tool,click,state,published}=setup(t,config);
  for (const changed of ['', '@another_channel']) {
    config.channel=channel;
    await tool({channel});
    config.channel=changed;
    await click();
    assert.equal(state.orchestra.approvals.at(-1).status,'failed');
    assert.equal(published.length,0);
  }
  config.channel=' -1001234567890 ';
  await tool({channel:'-1001234567890'});
  await click();
  assert.equal(published[0].body.chat_id,'-1001234567890');
});

test('long rich post uses identical multipart preview and approved cover even after original file removal',async t=>{
  const {tool,click,drafts,published,photo}=setup(t);
  const html='<h1>News</h1><h2>Details</h2><ul><li>New</li></ul><details><summary>Read</summary><p>'+ 'x'.repeat(22000) +'</p></details><hr/><footer>End</footer>';
  await tool({channel,photo,text:html});
  assert.equal(published.length,0);
  rmSync(photo);
  await click();
  await click();
  assert.equal(published.length,1);
  for (const [post,chat] of [[drafts[0],'123'],[published[0],channel]]) {
    assert.equal(post.method,'sendRichMessage');
    const form=richForm(post.body);
    assert.equal(form.get('chat_id'),chat);
    assert.deepEqual([...form.keys()],['chat_id','rich_message','cover']);
    assert.deepEqual(JSON.parse(form.get('rich_message')),{
      html:'<img src="tg://photo?id=cover"/>\n'+html,
      media:[{id:'cover',media:{type:'photo',media:'attach://cover'}}],
    });
    assert.equal(form.get('cover').type,'image/png');
    assert.equal(Buffer.from(await form.get('cover').arrayBuffer()).toString('hex'),'89504e470d0a1a0a');
  }
});

test('no duplicate existing image, markdown support and rich limit after cover insertion',async t=>{
  const {tool,photo,drafts}=setup(t);
  const html='<img alt="cover" src="tg://photo?id=cover" /><h1>News</h1>';
  await tool({text:html,photo});
  assert.equal(drafts[0].body.rich_message.html,html);
  await tool({format:'markdown',text:'# News',photo});
  assert.equal(drafts[1].body.rich_message.markdown,'![](tg://photo?id=cover)\n# News');
  await tool({format:'markdown',text:'x'.repeat(32768)});
  assert.equal(drafts[2].body.rich_message.markdown.length,32768);
  assert.throws(()=>validatePost('x'.repeat(32769)),/32768/);
  await assert.rejects(tool({photo,text:'x'.repeat(32768)}),/32768/);
  await assert.rejects(tool({format:'xml'}));
  assert.equal(drafts.length,3);
});

test('no peer, automation, forged approval, wrong channel or external file access',async t=>{
  const {tool,photo,root,published,drafts}=setup(t);
  for (const route of [{leader:false},{automatic:true},{workerNotice:true},{from:'peer'}]) await assert.rejects(tool({channel},route));
  for (const args of [{channel:'@elsewhere'},{mode:'channel'},{channel,ownerApproval:{}},{channel,approval:'yes'}]) await assert.rejects(tool(args));
  const link=join(root,'demo','bad.png');
  symlinkSync('/etc/hosts',link);
  await assert.rejects(tool({photo:link}));
  await assert.rejects(tool({photo:photo.slice(root.length+1)}));
  assert.deepEqual([drafts.length,published.length],[0,0]);
});


test('leader topic controls both JSON and multipart previews; approved channel has no thread',async t=>{
  const {api,state,tool,drafts,published,photo}=setup(t);
  const route={chatId:-100123,threadId:42};
  state.contexts['-100123:42']={...route,agentId:'agy',projectKey:'_root'};
  api.configure({...route,agent:'agy'});
  await tool({mode:'preview',chatId:5,threadId:7},route);
  assert.equal(drafts[0].body.chat_id,route.chatId);
  assert.equal(drafts[0].body.message_thread_id,42);
  await assert.rejects(tool({}, {...route,threadId:5}),/topic/i);
  const pending=await tool({channel,photo},route);
  const preview=richForm(drafts[1].body);
  assert.equal(preview.get('chat_id'),String(route.chatId));
  assert.equal(preview.get('message_thread_id'),'42');
  assert.equal(published.length,0);
  await api.approvals.decide(pending.id,true,123);
  assert.equal(published[0].body.chat_id,channel);
  assert.equal(richForm(published[0].body).has('message_thread_id'),false);
});


test('Siri can propose a channel post but cannot publish without the Telegram button',async t=>{
  const {tool,click,published}=setup(t);
  const pending=await tool({channel,mode:'channel'},{shortcutId:'siri',automatic:true});
  assert.equal(pending.status,'pending');
  assert.equal(published.length,0);
  await click(true,42);
  assert.equal(published.length,0);
  await click(true);
  assert.equal(published.length,1);
});

test('channel assistant post: fresh owner vote, configured channel only, never a payload address',()=>{
  const now=1_000_000, payload={id:'abc123',chat_id:-1009,rich_message:{html:'<h1>Hi</h1>'},cover:'Zm9v'};
  const post=channelAssistantPost(payload,now-1000,channel,now);
  assert.deepEqual(post,{method:'sendRichMessage',body:{chat_id:channel,rich_message:{html:'<h1>Hi</h1>'},cover:'Zm9v'}});
  assert.throws(()=>channelAssistantPost(payload,undefined,channel,now),/owner confirmation/);
  assert.throws(()=>channelAssistantPost(payload,now-61000,channel,now),/owner confirmation/);
  assert.throws(()=>channelAssistantPost(payload,now-1000,'',now),/TELEGRAM_POST_CHANNEL/);
  assert.throws(()=>channelAssistantPost({rich_message:{html:''}},now-1000,channel,now),/Invalid post/);
});

test('paragraphs keep a visible gap in preview and in the approved channel post, like the channel pipeline',async t=>{
  const {tool,click,drafts,published}=setup(t);
  const html='<h1>News</h1>\n<p>One</p>\n<p>Two</p><p>Three</p>\n<ul><li>x</li></ul>\n<p>Four</p>';
  const spaced='<h1>News</h1>\n<p>One</p><p><br/></p><p>Two</p><p><br/></p><p>Three</p>\n<ul><li>x</li></ul>\n<p>Four</p>';
  await tool({text:html});
  assert.equal(drafts[0].body.rich_message.html,spaced);
  await tool({channel,text:html});
  await click();
  assert.equal(published[0].body.rich_message.html,spaced);
  await tool({format:'markdown',text:'One\n\nTwo'});
  assert.equal(drafts.at(-1).body.rich_message.markdown,'One\n\nTwo');
});

test('mixed rich media survives gateway approval and multipart encoding', async () => {
  const { mediaPost, prepareMedia, previewFiles, userbotFiles, messageMedia } = await import('../src/channel/media.mjs');
  const bytes = Buffer.from([255, 216, 255, 0]);
  const files = ['photo', 'video', 'video', 'animation'].map((type, i) => ({ type, ref: { msg: i + 1 }, key: String(i) }));
  const { ready, uploads } = await prepareMedia(files, { call: async () => ({ data: bytes.toString('base64') }) });
  const payload = mediaPost('<h1>Heading</h1><p>Body</p>', ready, uploads);
  const post = channelAssistantPost(payload, 123, channel, 125);
  const form = richForm(post.body);
  assert.deepEqual(JSON.parse(form.get('rich_message')), payload.rich_message);
  assert.match(payload.rich_message.html, /<img.*photo\?id=m0.*video\?id=m1.*video\?id=m2.*video\?id=m3.*<p>Body/);
  for (const [i, file] of files.entries()) {
    const blob = form.get('m' + i);
    assert.deepEqual(Buffer.from(await blob.arrayBuffer()), bytes);
    assert.equal(blob.type, file.type === 'photo' ? 'image/jpeg' : 'video/mp4');
  }
  assert.throws(() => richForm({ ...post.body, uploads: [{ ...uploads[0], id: 'foreign' }] }), /Invalid attachment/);
  const blocks = files.map(({ type }, i) => ({ [type]: { file_id: 'id' + i } }));
  blocks[0].photo = [blocks[0].photo];
  const saved = previewFiles(ready, { rich_message: { blocks: [{ blocks }] } });
  assert.deepEqual(saved.map(x => x.fileId), ['id0', 'id1', 'id2', 'id3']);
  const large = [{ type: 'video', fileId: 'v', size: 100_000_000 }];
  const preview = { chatId: -100123, messageId: 5 };
  const remote = await userbotFiles(large, preview, { call: async () => ({ items: [{ type: 'video', key: '99' }] }) });
  assert.deepEqual(remote[0].ref, { id: '123', msg: 5 });
  await assert.rejects(userbotFiles(large, preview, { call: async () => null }), /cannot access/);
  const voice = messageMedia({ voice: { file_id: 'v' } });
  assert.equal(mediaPost('body', voice).rich_message.media[0].media.type, 'voice_note');
});
