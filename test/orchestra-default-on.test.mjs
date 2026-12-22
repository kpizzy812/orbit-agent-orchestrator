import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connectOrchestra } from '../src/orchestra/orchestra-bot.mjs';

process.env.ORBIT_LANG = 'en';
const owner = 42;
function setup(t, state = { onboarding: { step: 'done' }, contexts: {}, jobs: {}, history: {} }) {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-default-'));
  const sent = [];
  const dm = { chatId: owner, threadId: 0, projectKey: 'app', agentId: 'a', convId: 'main' };
  const api = connectOrchestra({ state, dir, owner, save() {}, getCtx: () => dm,
    getJobKey: c => `topic:${c.chatId}:${c.threadId}`, getProjectDir: p => `/projects/${p}`,
    registry: { list: () => ['a', 'b'].map(id => ({ id, resolvedBin: true })) },
    trusted: false, listProjects: () => ['app'], activeJobs: new Map(),
    enqueueTask: () => ({ queued: false }), stopJob: () => true,
    tgSend: async (chatId, threadId, text) => { sent.push({ chatId, threadId, text }); } });
  t.after(() => { api.close(); rmSync(dir, { recursive: true, force: true }); });
  return { api, state, sent, dm };
}

test('first owner message in the private chat enables the orchestrator with the default agent', async t => {
  const { api, state, sent, dm } = setup(t);
  assert.equal(api.enabled(), false);
  assert.equal(await api.autoEnable(dm, 'b'), true);
  assert.equal(api.enabled(), true);
  assert.equal(state.orchestra.agent, 'b');
  assert.equal(state.orchestra.chatId, owner);
  assert.match(sent[0].text, /Orchestrator is on\. Turn off: \/orchestrator off/);
  assert.equal(await api.autoEnable(dm, 'b'), false);
  assert.equal(sent.length, 1);
});

test('explicit /orchestrator off stops auto-enable until /orchestrator on', async t => {
  const { api, state, dm } = setup(t);
  await api.autoEnable(dm, 'a');
  await api.command(dm, '/orchestrator', 'off', false);
  assert.equal(api.enabled(), false);
  assert.equal(state.orchestra.explicitOff, true);
  assert.equal(await api.autoEnable(dm, 'a'), false);
  assert.equal(api.enabled(), false);
  await api.command(dm, '/orchestrator', 'on', false);
  assert.equal(api.enabled(), true);
  assert.equal(state.orchestra.explicitOff, undefined);
});

test('does not touch an already enabled state, other chats or topics', async t => {
  const { api, state, dm } = setup(t, { onboarding: { step: 'done' }, contexts: {}, jobs: {}, history: {},
    orchestra: { enabled: true, chatId: -100, threadId: 5, agent: 'b', peers: 'off', events: [], audit: [], meetings: [], spend: [], delivered: [] } });
  assert.equal(await api.autoEnable(dm, 'a'), false);
  assert.equal(state.orchestra.agent, 'b');
  assert.equal(state.orchestra.chatId, -100);
  const fresh = setup(t);
  assert.equal(await fresh.api.autoEnable({ ...dm, chatId: -100 }, 'a'), false);
  assert.equal(await fresh.api.autoEnable({ ...dm, threadId: 3 }, 'a'), false);
});
