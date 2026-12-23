import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connectOrchestra } from '../src/orchestra/orchestra-bot.mjs';

const owner = 42, forum = -100123;
const agents = [
  { id:'a', name:'Agent A', resolvedBin:'a', supportsEffort:true, effortLevels:['low','medium','high'],
    listModels:() => [{ id:'m1', label:'Model 1' }, { id:'m2', label:'Model 2' }, ...[3, 4, 5, 6, 7].map(n => ({ id:`m${n}`, label:`Model ${n}` }))] },
  { id:'b', name:'Agent B', resolvedBin:'b', supportsEffort:false, listModels:() => [{ id:'bm', label:'B model' }] },
];

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-lm-'));
  const state = { onboarding:{ step:'done' }, contexts:{}, jobs:{}, history:{} };
  const tasks = [], sent = [];
  const dm = { chatId:owner, threadId:0, projectKey:'app', agentId:'a', convId:'main' };
  const worker = { chatId:forum, threadId:5, isTopic:true, projectKey:'app', agentId:'a', models:{ a:'wm' }, efforts:{ a:'high' } };
  state.contexts[`${forum}:5`] = worker;
  const getCtx = (chat, thread) => thread ? { ...state.contexts[`${chat}:${thread}`], raw:state.contexts[`${chat}:${thread}`] } : { ...dm, models:{}, efforts:{} };
  const api = connectOrchestra({ state, dir, owner, save() {}, getCtx, getJobKey:c => `t:${c.threadId}`, getProjectDir:p => `/p/${p}`,
    registry:{ list:() => agents }, trusted:false, listProjects:() => ['app'], activeJobs:new Map(),
    enqueueTask(ctx, data) {
      const task = { ...data, id:tasks.length + 1, chatId:ctx.chatId, threadId:ctx.threadId, agentId:data.agentIdOverride, jobKey:data.jobKeyOverride };
      api.approvals.bind(task); tasks.push(task); return { queued:false };
    },
    stopJob() { return true; }, createProjectTopic:async (chatId, k, title, o) => {
      const c = { chatId, threadId:11, isTopic:true, projectKey:k, agentId:o.agentId, models:{}, efforts:{} };
      state.contexts[`${chatId}:11`] = c; return c;
    },
    topicDeepLink:() => 'link', tgSend:async (chatId, threadId, text, opts) => sent.push({ chatId, threadId, text, ...opts }) });
  t.after(() => { api.close(); rmSync(dir, { recursive:true, force:true }); });
  return { api, state, s:state.orchestra, tasks, sent, dm, worker, leaderCtx:() => state.contexts[`${forum}:11`] };
}
const find = (view, text) => view.reply_markup.inline_keyboard.flat().find(b => b.text.includes(text));
async function click(api, ctx, view, text) {
  let out; await api.callback(ctx, find(view, text).callback_data, p => { out = p; }, owner, 1); return out;
}

test('leader model/effort: select, show, apply to text and /o, reset', async t => {
  const { api, s, tasks, state, worker, leaderCtx } = setup(t);
  await api.command({ chatId:forum, threadId:1, projectKey:'app', agentId:'a' }, '/orchestrator', 'on', true);
  const ctx = leaderCtx();
  ctx.models.a = 'legacy';
  ctx.efforts.a = 'medium';
  const legacy = JSON.stringify(ctx);
  let view = api.menu(ctx);
  view = await click(api, ctx, view, 'Model');
  assert.match(view.text, /Model: legacy \(inherited\)/);
  assert.match(view.text, /Effort: medium \(inherited\)/);
  view = await click(api, ctx, view, 'Model 2');
  view = await click(api, ctx, view, 'high');
  assert.match(view.text, /Model: m2/);
  assert.match(view.text, /Effort: high/);
  assert.ok(find(view, '✅ Model 2') && find(view, '✅ high'));
  const before = JSON.stringify(state.contexts[`${forum}:5`]);
  // Telegram text path
  const text = api.prepare(ctx, { prompt:'hi' });
  const agent = agents[0];
  assert.deepEqual(api.launch({ ...text, agentId:'a' }, agent, { models:{ a:'ctx' }, efforts:{ a:'low' } }), { model:'m2', effort:'high' });
  // /o path
  await api.command(ctx, '/o', 'ping');
  assert.deepEqual(api.launch(tasks.at(-1), agent, { models:{}, efforts:{} }), { model:'m2', effort:'high' });
  // workers keep their own ctx settings
  const w = { agentId:'a', orchestra:{ target:'x', generation:s.generation } };
  assert.deepEqual(api.launch(w, agent, worker), { model:'wm', effort:'high' });
  assert.equal(JSON.stringify(state.contexts[`${forum}:5`]), before);
  // Leader conversation and legacy settings are untouched by resetting both choices.
  s.convId = 'L';
  view = await click(api, ctx, view, 'Reset both');
  assert.equal(s.convId, 'L');
  assert.equal(JSON.stringify(ctx), legacy);
  assert.ok(find(view, '✅ Model: CLI default') && find(view, '✅ Auto (CLI)'));
  assert.doesNotMatch(view.text, /inherited/);
  const textTask = { ...text, agentId:text.agentIdOverride };
  assert.deepEqual(api.launch(textTask, agent, ctx), { model:null, effort:null });
  await api.command(worker, '/o', 'ping');
  assert.deepEqual(api.launch(tasks.at(-1), agent, ctx), { model:null, effort:null });
  const delegated = { ...textTask, orchestra:{ ...textTask.orchestra, model:'delegated', effort:'low' } };
  assert.deepEqual(api.launch(delegated, agent, ctx), { model:'delegated', effort:'low' });
  const voice = { ...textTask, orchestra:{ ...textTask.orchestra, voice:true } };
  assert.deepEqual(api.launch(voice, agent, ctx), { model:'legacy', effort:'low' });
  voice.orchestra.meeting = true;
  assert.deepEqual(api.launch(voice, agent, ctx), { model:'legacy', effort:'medium' });
  assert.deepEqual(api.launch(w, agent, worker), { model:'wm', effort:'high' });
});

for (const [field, button, expected] of [
  ['model', 'Model: CLI default', { model:null, effort:'medium' }],
  ['effort', 'Auto (CLI)', { model:'legacy', effort:null }],
]) {
  test(`leader ${field} can use CLI default without changing the other inherited field`, async t => {
    const { api, s, tasks, sent, worker, leaderCtx } = setup(t);
    await api.command({ chatId:forum, threadId:1, projectKey:'app', agentId:'a' }, '/orchestrator', 'on', true);
    const ctx = leaderCtx(), agent = agents[0];
    ctx.models.a = 'legacy';
    ctx.efforts.a = 'medium';

    const prepared = api.prepare(ctx, { prompt:'hi' });
    const text = { ...prepared, agentId:prepared.agentIdOverride };
    await api.command(worker, '/o', 'hi');
    const run = task => api.launch(task, agent, ctx);
    assert.deepEqual(run(text), { model:'legacy', effort:'medium' });
    assert.deepEqual(run(tasks.at(-1)), { model:'legacy', effort:'medium' });

    // /model in the leader topic opens leader settings. A menu opened in a worker topic
    // still displays the leader's effective settings, not the worker's context.
    await api.command(ctx, '/model');
    const direct = sent.at(-1);
    assert.equal(direct.threadId, ctx.threadId);
    assert.match(direct.text, /Leader model.*Agent A/);
    let view = await click(api, worker, api.menu(worker), 'Model');
    assert.equal(view.text, direct.text);
    assert.match(view.text, /Model: legacy \(inherited\)/);
    assert.match(view.text, /Effort: medium \(inherited\)/);
    assert.equal(find(view, `✅ ${button}`), undefined);

    view = await click(api, ctx, direct, button);
    assert.ok(find(view, `✅ ${button}`));
    assert.match(view.text, field === 'model' ? /Model: CLI default\nEffort: medium \(inherited\)/
      : /Model: legacy \(inherited\)\nEffort: CLI default/);
    const persisted = JSON.parse(JSON.stringify(s));
    assert.equal(field === 'model' ? persisted.leaderModels.a : persisted.leaderEfforts.a, null);
    assert.deepEqual(run(text), expected);
    await api.command(worker, '/o', 'hi');
    assert.deepEqual(run(tasks.at(-1)), expected);
  });
}

test('leader model: per agent, unsupported effort ignored, stale buttons rejected after agent switch', async t => {
  const { api, s, state, leaderCtx } = setup(t);
  await api.command({ chatId:forum, threadId:1, projectKey:'app', agentId:'a' }, '/orchestrator', 'on', true);
  const ctx = leaderCtx();
  let view = await click(api, ctx, api.menu(ctx), 'Model');
  const old = find(view, 'Model 1').callback_data;
  await click(api, ctx, view, 'Model 1');
  assert.equal(s.leaderModels.a, 'm1');
  await api.command(ctx, '/orchestrator', 'agent b');
  assert.equal(s.agent, 'b');
  let shown;
  await api.callback(ctx, old, v => { shown = v; }, owner, 1);
  assert.match(shown.text, /outdated, nothing was done/); // a fresh menu, the old choice is not applied
  assert.equal(s.leaderModels.a, 'm1');
  view = await click(api, ctx, api.menu(ctx), 'Model');
  assert.match(view.text, /not supported/);
  assert.equal(find(view, 'high'), undefined);
  await click(api, ctx, view, 'B model');
  assert.equal(s.leaderModels.b, 'bm');
  const task = { agentId:'b', orchestra:{ leader:true, generation:s.generation } };
  assert.deepEqual(api.launch(task, agents[1], { models:{}, efforts:{ b:'high' } }), { model:'bm', effort:null });
  // a task still addressed to the previous agent does not pick up b's choice
  assert.equal(api.launch({ agentId:'a', orchestra:{ leader:true, generation:s.generation } }, agents[0], { models:{}, efforts:{} }).model, null);
  assert.ok(state.orchestra);
});

test('leader model: pages of 5, opens on current model page, effort and reset on every page', async t => {
  const { api, s, leaderCtx } = setup(t);
  await api.command({ chatId:forum, threadId:1, projectKey:'app', agentId:'a' }, '/orchestrator', 'on', true);
  const ctx = leaderCtx();
  let view = await click(api, ctx, api.menu(ctx), 'Model');
  assert.ok(find(view, 'Model 5') && !find(view, 'Model 6') && find(view, '1/2') && find(view, 'high') && find(view, 'Reset both'));
  view = await click(api, ctx, view, '\u25b6');
  assert.ok(find(view, 'Model 7') && !find(view, 'Model 1') && find(view, '2/2') && find(view, 'high') && find(view, 'Reset both'));
  view = await click(api, ctx, view, 'Model 7');
  assert.equal(s.leaderModels.a, 'm7');
  assert.ok(find(view, '\u2705 Model 7'));
  view = await click(api, ctx, api.menu(ctx), 'Model');
  assert.ok(find(view, '2/2') && find(view, 'Model 6'));
});
