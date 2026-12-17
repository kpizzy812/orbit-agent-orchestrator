import test from 'node:test';
import assert from 'node:assert/strict';
import { createPrivacy, openPrivacy, LEADER_SCOPE, PRIVATE_LEADER_SCOPE } from '../src/private/privacy.mjs';

const make = (env = {}) => {
  const state = {};
  let saves = 0;
  const privacy = createPrivacy({ state, env, save: () => { saves++; } });
  return { state, privacy, saves: () => saves };
};

test('a project is public until the owner flags it; the flag is persisted in the state', () => {
  const { state, privacy, saves } = make();
  assert.equal(privacy.isPrivate('app'), false);
  assert.deepEqual(privacy.check({ project: 'app', agent: 'claude' }), { ok: true });
  privacy.setPrivate('app', true);
  assert.equal(privacy.isPrivate('app'), true);
  assert.deepEqual(Object.keys(state.privacy.projects), ['app']);
  assert.ok(saves() >= 1);
  privacy.setPrivate('app', false);
  assert.equal(privacy.isPrivate('app'), false);
});

test('only a real project folder can be private, never the shared root or a path', () => {
  const { privacy } = make();
  for (const bad of ['_root', '', '../x', 'a/b', '.hidden', 'x'.repeat(80)]) assert.throws(() => privacy.setPrivate(bad, true), /project folder/);
  assert.deepEqual(privacy.list(), []);
});

test('routing: a sealed project accepts only private agents, a grant opens it to cloud agents', () => {
  const { privacy } = make();
  privacy.setPrivate('secret', true);
  for (const agent of ['agy', 'claude', 'codex', 'gemini', 'custom']) {
    const verdict = privacy.check({ project: 'secret', agent });
    assert.equal(verdict.ok, false, agent);
    assert.equal(verdict.code, 'private-project');
    assert.match(verdict.text, /private/);
  }
  assert.deepEqual(privacy.check({ project: 'secret', agent: 'vast' }), { ok: true });
  assert.deepEqual(privacy.check({ project: 'other', agent: 'claude' }), { ok: true });
  privacy.setCloudAccess('secret', true);
  assert.deepEqual(privacy.check({ project: 'secret', agent: 'claude' }), { ok: true });
  privacy.setCloudAccess('secret', false);
  assert.equal(privacy.check({ project: 'secret', agent: 'claude' }).ok, false);
});

test('a cloud grant needs a private project and disappears when the flag is removed', () => {
  const { privacy } = make();
  assert.throws(() => privacy.setCloudAccess('plain', true), /not private/);
  privacy.setPrivate('p', true);
  privacy.setCloudAccess('p', true);
  privacy.setPrivate('p', false);
  privacy.setPrivate('p', true);
  assert.equal(privacy.cloudAllowed('p'), false, 'a re-flagged project starts sealed again');
});

test('inherited object keys are never treated as private projects', () => {
  const { privacy } = make();
  for (const key of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
    assert.equal(privacy.isPrivate(key), false);
    assert.equal(privacy.check({ project: key, agent: 'claude' }).ok, true);
  }
  privacy.setPrivate('constructor', true);
  assert.equal(privacy.isPrivate('constructor'), true, 'a folder with an inherited-looking name can still be flagged');
  assert.equal(privacy.isPrivate('toString'), false);
});

test('visibility: a cloud viewer never sees a sealed project, a private viewer sees everything', () => {
  const { privacy } = make();
  privacy.setPrivate('secret', true);
  assert.equal(privacy.visibleTo({ viewerAgent: 'claude', project: 'secret' }), false);
  assert.equal(privacy.visibleTo({ viewerAgent: undefined, project: 'secret' }), false);
  assert.equal(privacy.visibleTo({ viewerAgent: 'vast', project: 'secret' }), true);
  assert.equal(privacy.visibleTo({ viewerAgent: 'claude', project: 'open' }), true);
  privacy.setCloudAccess('secret', true);
  assert.equal(privacy.visibleTo({ viewerAgent: 'claude', project: 'secret' }), true);
});

test('orchestrator dispatch: a private orchestrator needs the owner switch before it calls cloud agents', () => {
  const { privacy } = make();
  privacy.setPrivate('secret', true);
  const ask = (leaderAgent, project, agent) => privacy.checkDispatch({ leaderAgent, project, agent });
  assert.equal(ask('vast', 'secret', 'vast').ok, true);
  assert.equal(ask('vast', 'open', 'vast').ok, true);
  assert.equal(ask('vast', 'open', 'claude').code, 'private-leader');
  privacy.setCloudWorkers(true);
  assert.equal(ask('vast', 'open', 'claude').ok, true);
  assert.equal(ask('vast', 'secret', 'claude').code, 'private-project', 'the workers switch does not unseal a project');
  privacy.setCloudAccess('secret', true);
  assert.equal(ask('vast', 'secret', 'claude').ok, true);
  assert.equal(ask('claude', 'open', 'agy').ok, true, 'a cloud leader is not restricted for ordinary projects');
});

test('worker notes reach a cloud leader only from public projects', () => {
  const { privacy } = make();
  privacy.setPrivate('secret', true);
  assert.equal(privacy.mayNotify({ leaderAgent: 'claude', project: 'secret' }), false);
  assert.equal(privacy.mayNotify({ leaderAgent: 'vast', project: 'secret' }), true);
  assert.equal(privacy.mayNotify({ leaderAgent: 'claude', project: 'open' }), true);
});

test('memory scope of a private orchestrator is separate from the cloud one', () => {
  const { privacy } = make();
  assert.equal(privacy.leaderScope('claude'), LEADER_SCOPE);
  assert.equal(privacy.leaderScope('vast'), PRIVATE_LEADER_SCOPE);
  assert.notEqual(LEADER_SCOPE, PRIVATE_LEADER_SCOPE);
  privacy.setPrivate('secret', true);
  assert.equal(privacy.recallAllowed({ project: 'secret', agent: 'claude' }), false);
  assert.equal(privacy.recallAllowed({ project: 'secret', agent: 'vast' }), true);
});

test('ORBIT_PRIVATE_AGENTS extends the private backends with a validated id list', () => {
  const { privacy } = make({ ORBIT_PRIVATE_AGENTS: 'local, bad id,../x' });
  assert.equal(privacy.isPrivateAgent('local'), true);
  assert.equal(privacy.isPrivateAgent('bad id'), false);
  assert.equal(privacy.isPrivateAgent('../x'), false);
  assert.equal(privacy.isPrivateAgent('vast'), true);
  assert.equal(privacy.isPrivateAgent('claude'), false);
});

test('sealed folders for the guard exclude granted projects and prune forgets deleted folders', () => {
  const { privacy } = make();
  privacy.setPrivate('a', true);
  privacy.setPrivate('b', true);
  privacy.setCloudAccess('b', true);
  assert.deepEqual(privacy.sealedDirs('/p'), ['/p/a']);
  privacy.prune(key => key === 'b');
  assert.deepEqual(privacy.list().map(x => x.project), ['b']);
});

test('a corrupted state field is repaired instead of crashing', () => {
  for (const bad of [null, [], 'x', 5, { projects: [] }, { projects: 'x' }]) {
    const state = { privacy: bad };
    const privacy = createPrivacy({ state });
    assert.equal(privacy.isPrivate('a'), false);
    privacy.setPrivate('a', true);
    assert.equal(privacy.isPrivate('a'), true);
  }
});

test('the open policy used when privacy is not wired never blocks anything', () => {
  assert.equal(openPrivacy.check({ project: 'x', agent: 'claude' }).ok, true);
  assert.equal(openPrivacy.visibleTo({ viewerAgent: 'claude', project: 'x' }), true);
  assert.equal(openPrivacy.leaderScope('claude'), LEADER_SCOPE);
});
