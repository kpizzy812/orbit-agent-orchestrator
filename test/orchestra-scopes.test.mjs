import test from 'node:test';
import assert from 'node:assert/strict';
import { createOrchestra } from '../src/orchestra/orchestra.mjs';
import { createScopes } from '../src/orchestra/scopes.mjs';

process.env.ORBIT_LANG = 'en';
const OWNER = 42;
const HOUR = 3_600_000;

function fixture() {
  let clock = Date.UTC(2026, 11, 23, 9);
  const state = { onboarding: { step: 'done' } };
  const tasks = [];
  const bus = createOrchestra({ state, owner: OWNER, save() {}, now: () => clock, agents: () => ['agy'], projects: () => ['app', 'site'],
    sessions: () => [{ id: 'w1', project: 'app', agent: 'agy' }], memory: { context: () => '', finish() {} }, scheduler: { list: () => [], observe() {} },
    notifyApproval: async () => ({ message_id: 9 }),
    submit: (dest, prompt, meta) => { tasks.push({ prompt, dest, orchestra: meta }); return { taskId: tasks.length }; } });
  bus.configure({ chatId: -100, threadId: 7, agent: 'agy' });
  const leader = extra => ({ generation: state.orchestra.generation, leader: true, ...extra });
  return { state, tasks, bus, leader, advance: ms => { clock += ms; } };
}
const delegate = (text, extra = {}) => ({ action: 'delegate', project: 'app', agent: 'agy', text, ...extra });

test('owner grants, lists and revokes read-only scopes; bad input is refused', () => {
  const s = {};
  let clock = 0;
  const scopes = createScopes({ s, owner: OWNER, now: () => clock, save() {}, projects: () => ['app'] });
  assert.throws(() => scopes.grant({ kind: 'db-copy', project: 'app', actor: 7 }), /Owner only/);
  assert.throws(() => scopes.grant({ kind: 'prod-write', project: 'app', actor: OWNER }), /Unknown scope/);
  assert.throws(() => scopes.grant({ kind: 'logs', project: 'nope', actor: OWNER }), /Unknown project/);
  assert.throws(() => scopes.grant({ kind: 'logs', project: 'app', hours: 721, actor: OWNER }), /1 to 720/);
  assert.match(scopes.command('grant db-copy app 48', OWNER), /Scope #\w+: db-copy for app/);
  assert.ok(scopes.active('app', 'db-copy'));
  assert.equal(scopes.active('app', 'logs'), null);
  assert.match(scopes.command('list', OWNER), /db-copy · app · until .* used 0×/);
  clock += 49 * HOUR;
  assert.equal(scopes.active('app', 'db-copy'), null, 'expired');
  scopes.grant({ kind: 'logs', project: '*', actor: OWNER });
  assert.ok(scopes.active('app', 'logs'), 'a wildcard grant covers every project');
  assert.equal(scopes.revoke('all', OWNER), 1);
  assert.equal(scopes.active('app', 'logs'), null);
});

test('a delegate with a granted scope reaches the worker with a server-written line and a verifiable proof', async () => {
  const h = fixture();
  await assert.rejects(h.bus.tool(h.leader(), delegate('read the db copy for ticket 12', { scope: 'db-copy' })), /No active scope db-copy for project app/);
  const grant = h.bus.scopes.grant({ kind: 'db-copy', project: 'app', hours: 2, actor: OWNER });
  await h.bus.tool(h.leader(), delegate('read the db copy for ticket 12', { scope: 'db-copy' }));
  const task = { ...h.tasks[0], id: 1, projectKey: 'app', agentId: 'agy', orchestra: h.tasks[0].orchestra };
  assert.deepEqual(task.orchestra.scope, { id: grant.id, kind: 'db-copy', project: 'app' });
  assert.match(h.bus.context(task, 'q'), /pre-approved the read-only scope db-copy for project app/);
  const proof = await h.bus.tool({ ...task.orchestra, projectKey: 'app' }, { action: 'scope' });
  assert.equal(proof.id, grant.id);
  assert.equal(proof.readOnly, true);
  assert.equal(await h.bus.tool({ ...task.orchestra, projectKey: 'app' }, { action: 'approval' }), null, 'a scope is not an approval');
  assert.equal(h.bus.scopes.list()[0].uses, 1);
  // Revoked or expired: neither the prompt line nor the proof survive.
  h.bus.scopes.revoke(grant.id, OWNER);
  assert.doesNotMatch(h.bus.context(task, 'q'), /pre-approved/);
  assert.equal(await h.bus.tool({ ...task.orchestra, projectKey: 'app' }, { action: 'scope' }), null);
});

test('a scope never replaces an approval and cannot be attached by a worker or to another project', async () => {
  const h = fixture();
  h.bus.scopes.grant({ kind: 'db-copy', project: 'site', actor: OWNER });
  await assert.rejects(h.bus.tool(h.leader(), delegate('read the db copy', { scope: 'db-copy' })), /No active scope/);
  h.bus.scopes.grant({ kind: 'db-copy', project: 'app', actor: OWNER });
  await assert.rejects(h.bus.tool(h.leader(), delegate('read the db copy, then deploy to prod', { scope: 'db-copy' })), /approval/i);
  await assert.rejects(h.bus.tool({ generation: h.state.orchestra.generation, convId: 'w9', agentId: 'agy', projectKey: 'app' },
    { action: 'send', target: 'w1', text: 'read it', scope: 'db-copy' }), /Only the orchestrator can attach a scope/);
  assert.equal(h.tasks.length, 0);
});

test('the leader sees active scopes in one line', () => {
  const h = fixture();
  assert.equal(h.bus.scopes.leaderLine(), '');
  h.bus.scopes.grant({ kind: 'logs', project: 'app', actor: OWNER });
  assert.match(h.bus.scopes.leaderLine(), /logs@app/);
});
