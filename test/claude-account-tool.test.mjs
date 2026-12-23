import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.ORBIT_LANG = 'en';
const { createOrchestra } = await import('../src/orchestra/orchestra.mjs');

test('the orchestrator switches the Claude account only in the owner\'s own turn', async () => {
  let manual = { reserve: 'spare', primary: 'main', leader: false, tasks: false };
  const calls = [];
  const state = { onboarding: { step: 'done' } };
  const bus = createOrchestra({ state, owner: 42, save() {}, agents: () => ['claude'], projects: () => ['app'], sessions: () => [],
    memory: { context: () => '' }, submit: () => {},
    accounts: { manual: () => manual,
      tasks: on => { calls.push(['tasks', on]); manual = { ...manual, tasks: on }; return true; },
      use: id => { calls.push(['use', id]); return true; } } });
  bus.configure({ chatId: -100, threadId: 7, agent: 'claude' });
  const leader = extra => ({ generation: state.orchestra.generation, leader: true, ...extra });
  const ask = (route, extra = {}) => bus.tool(route, { action: 'account', scope: 'tasks', account: 'reserve', ...extra });
  const refused = /owner's direct request/;
  await assert.rejects(ask(leader()), refused, 'a turn the owner did not write');
  await assert.rejects(ask(leader({ ownerAsked: true, automatic: true })), refused);
  await assert.rejects(ask(leader({ ownerAsked: true, workerNotice: true })), 'a worker report');
  await assert.rejects(ask(leader({ ownerAsked: true, from: 'w1' })), refused);
  await assert.rejects(ask({ generation: state.orchestra.generation, ownerAsked: true }), 'a worker');
  assert.deepEqual(calls, []);
  await ask(leader({ ownerAsked: true }));
  await ask(leader({ ownerAsked: true }), { scope: 'orchestrator', account: 'primary' });
  assert.deepEqual(calls, [['tasks', true], ['use', 'main']]);
});
