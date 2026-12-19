import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOrchestra } from '../src/orchestra/orchestra.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'orch-mem-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const calls = { finish: [], recall: [], observed: [] };
  const memory = {
    context: () => '',
    finish: event => calls.finish.push(event),
    tool: (project, args) => { calls.recall.push(project); return { ok: true, items: [`#1 knowledge v1: card of ${project}`] }; },
  };
  const state = { onboarding: { step: 'done' } };
  const bus = createOrchestra({ dir, state, memory, sessions: () => [], agents: () => ['agy'], projects: () => ['demo', 'other'], save: () => {},
    scheduler: { observe: e => calls.observed.push(e.event), list: () => [], cancel() {} }, submit: async () => ({}), notifyApproval: async () => ({}), owner: 1 });
  bus.configure({ chatId: 1, threadId: 1, agent: 'agy' });
  return { bus, calls, generation: state.orchestra.generation };
}

test('an owner stop reaches memory as its own outcome', async t => {
  const { bus, calls, generation } = fixture(t);
  const task = { id: 5, projectKey: 'demo', agentId: 'agy', prompt: 'work', orchestra: { generation } };
  await bus.finish(task, 'c1', 'Stopped', false, 'stopped');
  await bus.finish({ ...task, id: 6 }, 'c1', 'boom', false);
  assert.equal(calls.finish[0].outcome, 'stopped');
  assert.equal(calls.finish[0].ok, false);
  assert.equal(calls.finish[1].outcome, undefined);
  assert.deepEqual(calls.observed, ['failed']);
});

test('the leader also recalls the cards of the current project, not only its own', t => {
  const { bus, calls, generation } = fixture(t);
  const prompt = bus.context({ projectKey: 'demo', agentId: 'agy', orchestra: { leader: true, generation } }, 'status please');
  assert.ok(calls.recall.includes('demo'));
  assert.match(prompt, /card of demo/);
  calls.recall.length = 0;
  bus.context({ projectKey: '_root', agentId: 'agy', orchestra: { leader: true, generation, returnProject: 'other' } }, 'status');
  assert.deepEqual(calls.recall, ['other']);
  calls.recall.length = 0;
  bus.context({ projectKey: '_root', agentId: 'agy', orchestra: { leader: true, generation } }, 'what is new in demo');
  assert.deepEqual(calls.recall, ['demo']);
});
