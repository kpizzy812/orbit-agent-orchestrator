import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentRegistry } from '../src/agents/agents.mjs';
import { voiceTurn, turnEffort } from '../src/voice/voice-turn.mjs';
import { turnReader } from '../src/miniapp/web/voice.js';
import { recoveryEntries } from '../src/gateway/gateway-policy.mjs';

test('spoken turns stream public text only, not tools, reasoning or helper responses', () => {
  const out = [];
  const turn = voiceTurn({id:42, orchestra:{voice:true, leader:true}}, e => out.push(e));
  const acc = {onTextDelta:turn.delta, streamed:''};
  const agent = createAgentRegistry().getExact('claude');
  function feed(type, text, parent_tool_use_id) {
    agent.parseLine(JSON.stringify({type:'stream_event', parent_tool_use_id, event:{type:'content_block_delta', delta:{type,text}}}),acc);
  }
  feed('thinking_delta','ignored');
  feed('text_delta','ignored','child');
  feed('input_json_delta','ignored');
  feed('text_delta','Done');
  turn.finish('Done.\nMEMORY {"type":"lesson"}');
  assert.deepEqual(out, [
    {target:'orchestrator', turn:'42', text:'Done', done:false},
    {target:'orchestrator', turn:'42', text:'Done.', done:true},
  ]);
  assert.equal(voiceTurn({id:7}, () => {}), null);
});

test('every UTF-16 stream boundary: neither partial headers, fences nor link targets consume the speech cursor',()=>{
  const raw='**🎤 Request?**\r\n🎤 More!\n\n**Answer.**\n```js\ndo not say!\n```\n'+
    'Look. [summary](https://example.invalid/a_(b)?token=private) in 3.14 seconds. _Next_.\nMEMORY {"private":1}';
  const expected='Answer.\nLook. summary in 3.14 seconds. Next.';
  for(const mode of ['client','delta','block']) {
    const said=[],rows=[],frames=[];
    const reader=turnReader(()=>t=>rows.push(t),t=>said.push(t),()=>false);
    const deliver=e=>{frames.push(e.text);reader.update(e,'Orbit');};
    const task={id:1,orchestra:{voice:true,leader:true}};
    let now=0;
    const stream=voiceTurn(task,deliver,()=>now+=121);
    const event={turn:'1',target:'orchestrator'};
    for(let i=1;i<=raw.length;i++) {
      if(mode==='delta') stream.delta(raw[i-1]);
      else if(mode==='block') stream.block(raw.slice(0,i));
      else deliver({...event,text:raw.slice(0,i),done:false});
    }
    assert.deepEqual(said,['Answer.','Look.','summary in 3.14 seconds.','Next.'],mode);
    stream.finish(raw);
    reader.update({...event,text:raw,done:true},'Orbit');
    assert.equal(said.length,4);
    assert.equal(rows.at(-1),expected);
    for(const text of mode==='client' ? rows : frames) {
      assert.doesNotMatch(text,/Request|More|do not say|example|private|[🎤*`]/u);
      assert.ok(text.isWellFormed());
    }
  }
});

test('mixed markdown is removed before the 160 character speech cut, no replay on polling',()=>{
  const raw='### **Status** ###\n---\n— **Checked.**\n🎤 Someone else\'s answer?\n- Item **one**.\n• Item two.\n===\n'+
    '| Project | Status |\n|:---|---:|\n| `bot` | Ready ✅ |\n| app | Queued |\n'+
    '**Look:** [page](https://site.test/'+ 'long/private/'.repeat(20) +') and www.site.test.';
  const said=[];
  const reader=turnReader(()=>()=>{},text=>said.push(text),()=>false);
  const event={target:'a',turn:'2'};
  for(let i=1;i<=raw.length;i++) reader.update({...event,text:raw.slice(0,i)},'A');
  reader.update({...event,text:raw,done:true},'A');
  reader.update({...event,text:raw,done:true},'A');
  assert.deepEqual(said,['Status','Checked.','Item one.','Item two.','Project, Status','bot, Ready','app, Queued','Look: page and [link].']);
});

test('only the first audible sentence bypasses throttling, even after long discarded deltas',()=>{
  const frames=[];
  const stream=voiceTurn({id:42,orchestra:{voice:true,leader:true}},e=>frames.push(e.text),()=>0);
  for(const delta of ['🎤 '+ 'question? '.repeat(500),'\r','\n**Hel','lo.','** Next.']) stream.delta(delta);
  assert.deepEqual(frames,['Hel','Hello.']);
  stream.finish('🎤 Question?\n**Hello.** Next.');
  assert.equal(frames.at(-1),'Hello. Next.');
});

test('a quiet final never flushes a draft, and long phrases split on whole code points',()=>{
  const said=[];
  const reader=turnReader(()=>()=>{},text=>said.push(text),()=>false);
  const update=(turn,text,done)=>reader.update({target:'a',turn,text,done},'A');
  update('1','Draft',false);
  update('1','[QUIET]',true);
  assert.deepEqual(said,[]);
  const raw='a,'.repeat(79)+'a'+'𐐀'+'b,'.repeat(25)+'b.';
  update('2',raw,true);
  assert.equal(said.join(''),raw);
  assert.ok(said.every(t=>t.isWellFormed() && t.length<=160));
});

test('gateway starts worker for pending deployment watches even without jobs', () => {
  assert.deepEqual(recoveryEntries({deploymentWatches:{id:{chatId:-123}}},true),[{active:{chatId:-123}}]);
});


test('agy sentence completion bypasses throttling without waiting for CLI exit', () => {
  const out=[];
  const task={id:1,orchestra:{voice:true,leader:true}};
  const turn=voiceTurn(task,e=>out.push(e),()=>0);
  const agent=createAgentRegistry().getExact('agy');
  const acc={streamed:''};
  for(const text_delta of ['He','llo','.']) {
    agent.parseLine(JSON.stringify({event:'step_update',step_update:{step_type:'agent_response',text_delta}}),acc);
    turn.block(acc.streamed);
  }
  assert.deepEqual(out.map(e=>e.text),['He','Hello.']);
  assert.equal(out[1].done,false);
  assert.equal(turnEffort(agent,task,'high'),'low');
  assert.equal(turnEffort(agent,{},'high'),'high');
  assert.equal(turnEffort(agent,{orchestra:{voice:true,meeting:'a'}},'high'),'high');
  assert.equal(turnEffort({supportsEffort:false},task,'high'),null);
});
