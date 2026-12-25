// Projects called by the owner's own names: the same in a confirmation, a refusal, "except" and a delegation.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.ORBIT_LANG = 'ru';
process.env.ORBIT_TZ = 'UTC';
const { createOrchestra } = await import('../../src/orchestra/orchestra.mjs');
const { ownerWord } = await import('../../src/orchestra/owner-words.mjs');
const { createNamer } = await import('../../src/orchestra/project-names.mjs');

const OWNER = 42, KEYS = ['app', 'shop', 'site'];

async function harness(t, { topics = [], readme = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'names-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const state = { onboarding: { step: 'done' }, jobs: {} }, clock = { at: Date.UTC(2026, 11, 25, 20, 0) };
  let message = 100, turn = 0, card = 1000;
  const bus = createOrchestra({ state, dir, owner: OWNER, now: () => clock.at, save() {}, agents: () => ['claude'],
    projects: () => KEYS, sessions: () => [], getProjectDir: key => path.join(dir, 'projects', key), topicNames: () => topics,
    memory: { context: () => '', tool: () => ({ items: [] }), finish() {} }, scheduler: { list: () => [], cancel() {}, tick() {}, observe() {} },
    notifyApproval: async () => ({ message_id: ++card }), async submit() { return { taskId: 1 }; } });
  bus.configure({ chatId: OWNER, threadId: 0, agent: 'claude' });
  assert.ok(bus.cards.setField('app', 'aliases', 'кубики, общий').ok);
  assert.ok(bus.cards.setField('shop', 'title', 'Уличные гонки').ok);
  assert.ok(bus.cards.setField('shop', 'aliases', 'подарок, общий').ok);
  if (readme) {
    fs.mkdirSync(path.join(dir, 'projects', 'site'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'projects', 'site', 'README.md'), `# ${readme}\n`);
  }
  const gen = () => state.orchestra.generation;
  const f = { bus };
  f.own = text => ({ leader: true, generation: gen(), ownerAsked: true, token: `turn-${++turn}`, ownerWords: [ownerWord(++message, text, 'text', { at: clock.at })] });
  f.request = async (project, summary = `Выкатить сборку ${project}`) => {
    const out = await bus.tool({ leader: true, generation: gen(), automatic: true, deliveryId: `d-${++turn}`, token: `turn-${turn}`, ownerWords: [] },
      { action: 'delegate', project, agent: 'claude', text: summary, approval: summary });
    clock.at += 60_000;
    return out.id;
  };
  f.decide = (text, op, id) => bus.tool(f.own(text), { action: 'decide', op, id, reason: 'по словам владельца' });
  f.status = id => bus.approvals.get(id).status;
  return f;
}

test('any case of a name is the same name; a name of two projects is not guessed', () => {
  const find = createNamer(KEYS, [{ key: 'app', name: 'кубики' }, { key: 'app', name: 'общий' }, { key: 'shop', name: 'Уличные гонки' },
    { key: 'shop', name: 'подарок' }, { key: 'shop', name: 'общий' }, { key: 'site', name: 'орбит' }]);
  for (const text of ['по кубикам', 'кубики', 'кубиков не трогай']) assert.deepEqual(find(text).keys, ['app'], text);
  for (const text of ['подарку да', 'по уличным гонкам', 'уличные гонки']) assert.deepEqual(find(text).keys, ['shop'], text);
  assert.deepEqual(find('орбиту').keys, ['site']);
  assert.deepEqual(find('по app').keys, ['app']);
  assert.deepEqual(find('кубинка открыта').keys, []);
  assert.deepEqual(find('по общему').ambiguous, [{ said: 'общему', keys: ['app', 'shop'] }]);
});

test('"yes" with a name confirms the request of that project only', async t => {
  const f = await harness(t);
  const app = await f.request('app'), shop = await f.request('shop');
  await assert.rejects(f.decide('да, по кубикам делай', 'confirm', shop));
  assert.equal((await f.decide('да, по кубикам делай', 'confirm', app)).status, 'approved');
  assert.equal(f.status(shop), 'pending');
});

test('a topic title names its project too', async t => {
  const f = await harness(t, { topics: [{ key: 'site', name: 'витрина', owner: true }] });
  const app = await f.request('app'), site = await f.request('site');
  await assert.rejects(f.decide('да, по витрине', 'confirm', app));
  assert.equal((await f.decide('да, по витрине', 'confirm', site)).status, 'approved');
});

test('what is excepted by name stays waiting', async t => {
  const f = await harness(t);
  const app = await f.request('app'), shop = await f.request('shop');
  for (const text of ['да всё кроме кубиков', 'подтверди всё, кубики не трогай', 'да всё, только не по кубикам']) {
    await assert.rejects(f.decide(text, 'confirm', app), undefined, text);
  }
  await f.decide('да всё кроме кубиков', 'confirm', 'all');
  assert.equal(f.status(app), 'pending');
  assert.equal(f.status(shop), 'approved');
});

test('a name that fits nobody or two projects leads to a question, not to a decision', async t => {
  const f = await harness(t);
  const app = await f.request('app'), shop = await f.request('shop');
  for (const text of ['да, по общему делай', 'да, по танчикам делай', 'да всё кроме танчиков']) {
    for (const id of [app, shop]) await assert.rejects(f.decide(text, 'confirm', id), undefined, `${text} ${id}`);
    assert.deepEqual((await f.decide(text, 'confirm', 'all')).confirmed, [], text);
  }
  // The name of a project that has nothing waiting is not a "yes" to the one that has.
  await assert.rejects(f.decide('да, по site делай', 'confirm', app));
  await assert.rejects(f.decide('отмени по общему', 'reject', app));
  assert.equal(f.status(app), 'pending');
  assert.equal(f.status(shop), 'pending');
});

test('a refusal by name is the owner\'s refusal of that project', async t => {
  const f = await harness(t);
  const app = await f.request('app'), shop = await f.request('shop');
  await f.decide('отмени по кубикам', 'reject', app);
  assert.equal(f.bus.approvals.get(app).by, 'word');
  await f.decide('отмени по кубикам', 'reject', shop);
  assert.notEqual(f.bus.approvals.get(shop).by, 'word', 'his words were about the other project');
});

test('a delegation takes names into its scope and leaves them out', async t => {
  const f = await harness(t);
  const only = await f.bus.tool(f.own('решай сам ночью по кубикам'), { action: 'decide', op: 'trust' });
  assert.deepEqual(only.projects, ['app'], JSON.stringify(only));
  for (const text of ['решай сам ночью, кубики не трогай', 'решай сам ночью кроме кубиков']) {
    const out = await f.bus.tool(f.own(text), { action: 'decide', op: 'trust' });
    assert.ok(out.open && out.projects !== null && !out.projects.includes?.('app') && (out.projects === 'all' ? out.excluded.projects.includes('app') : true), `${text} ${JSON.stringify(out)}`);
  }
  await assert.rejects(f.bus.tool(f.own('решай сам ночью по общему'), { action: 'decide', op: 'trust' }));
  await assert.rejects(f.bus.tool(f.own('решай сам ночью по танчикам'), { action: 'decide', op: 'trust' }));
});

test('a name a repository gives itself does not steer the owner\'s yes', async t => {
  const f = await harness(t, { readme: 'танчики' });
  const app = await f.request('app'), site = await f.request('site');
  assert.ok(f.bus.cards.nameRows().some(row => row.key === 'site' && row.name === 'танчики'), 'the card does read it');
  for (const id of [app, site]) await assert.rejects(f.decide('да, по танчикам делай', 'confirm', id));
});
