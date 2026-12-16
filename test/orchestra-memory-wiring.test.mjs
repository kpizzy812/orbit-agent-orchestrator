import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOrchestra } from '../src/orchestra/orchestra.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'orch-mem-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const calls = { finish: [], recall: [] };
  const memory = {
    context: () => '',
    finish: event => calls.finish.push(event),
    tool: (project, args, taskId) => {
      if (args.action === 'suggest') { calls.suggestTask = taskId; return { ok: true }; }
      calls.recall.push(project);
      return { ok: true, items: [`#1 knowledge v1: card of ${project}`] };
    },
  };
  const state = { onboarding: { step: 'done' } };
  const bus = createOrchestra({ dir, state, memory, sessions: () => [], agents: () => ['agy'], projects: () => ['demo', 'other'], save: () => {},
    scheduler: { observe() {}, list: () => [], cancel() {} }, submit: async () => ({}), notifyApproval: async () => ({}), owner: 1 });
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
});

test('suggest uses the task identity on the route', async t => {
  const {bus, calls, generation} = fixture(t);
  await bus.tool({generation, projectKey:'demo', taskId:7}, {action:'suggest', text:'Check output', taskId:42});
  assert.equal(calls.suggestTask, 7);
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
