import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connectOrchestra } from '../src/orchestra/orchestra-bot.mjs';

const owner = 42, forum = -100123;
const codexModels = [{ id:'gpt-6.3-astra' }, { id:'gpt-6.2-astra' }, { id:'gpt-6.2-sol' }];
const registryAgents = [
  { id:'claude', bin:'claude', resolvedBin:'/usr/bin/claude', listModels:() => [{ id:'opus' }] },
  { id:'codex', bin:'codex', resolvedBin:'/usr/bin/codex', listModels:() => codexModels },
  { id:'gemini', bin:'gemini', resolvedBin:null, installHint:'npm install -g @google/gemini-cli', listModels:() => [] },
  { id:'vast', bin:'claude', resolvedBin:'/usr/bin/claude', listModels:() => [] },
];

async function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-explain-'));
  t.after(() => rmSync(dir, { recursive:true, force:true }));
  const state = { onboarding:{ step:'done' }, contexts:{}, jobs:{}, history:{} };
  const tasks = [];
  const registry = { list:() => registryAgents, getExact:id => registryAgents.find(a => a.id === id) || null };
  const api = connectOrchestra({ state, dir, owner, save() {}, getCtx:() => ({ chatId:owner, threadId:0, projectKey:'app', agentId:'claude', models:{}, efforts:{} }),
    getJobKey:c => `t:${c.threadId}`, getProjectDir:p => `/p/${p}`, registry, trusted:false, listProjects:() => ['street-racing'], activeJobs:new Map(),
    enqueueTask(ctx, data) { tasks.push(data); return { queued:false }; }, stopJob() { return true; },
    createProjectTopic:async (chatId, k, title, o) => (state.contexts[`${chatId}:11`] = { chatId, threadId:11, isTopic:true, projectKey:k, agentId:o.agentId, models:{}, efforts:{} }),
    topicDeepLink:() => 'link', tgSend:async () => {} });
  await api.command({ chatId:forum, threadId:1, projectKey:'street-racing', agentId:'claude' }, '/orchestrator', 'on', true);
  const route = { generation:state.orchestra.generation, leader:true };
  const delegate = (agent, extra = {}) => api.tool(route, { action:'delegate', project:'street-racing', agent, text:'3D', ...extra });
  return { delegate, tasks };
}

test('unknown agent that is a model alias names the right agent and model, even with effort', async t => {
  const { delegate, tasks } = await setup(t);
  for (const extra of [{}, { effort:'high' }]) {
    await assert.rejects(delegate('astra', extra), e => /"astra" is not an agent but a codex model/.test(e.message) &&
      /agent:"codex", model:"gpt-6\.3-astra"/.test(e.message) && /Available: claude, codex\./.test(e.message));
  }
  assert.equal(tasks.length, 0);
});

test('explains unregistered, not installed and untrusted agents', async t => {
  const { delegate } = await setup(t);
  await assert.rejects(delegate('nova'), /"nova" is not registered.*Available: claude, codex\./);
  await assert.rejects(delegate('gemini', { effort:'high' }), /"gemini" is not installed on the host: binary gemini was not found in PATH \(npm install -g @google\/gemini-cli\)/);
  await assert.rejects(delegate('vast'), /vast agent is available only to the instance owner/);
});

test('short model alias resolves to the newest listed model; exact and unknown ids pass through', async t => {
  const { delegate, tasks } = await setup(t);
  await delegate('codex', { model:'astra' });
  await delegate('codex', { model:'gpt-6.2-astra' });
  await delegate('codex', { model:'gpt-custom' });
  await delegate('claude', { model:'claude-opus-5-5' });
  const models = tasks.map(task => task.orchestra?.model ?? task.modelOverride ?? task.model);
  assert.deepEqual(models, ['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-custom', 'claude-opus-5-5']);
});
