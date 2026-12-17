import test from 'node:test';
import assert from 'node:assert/strict';
import { createPrivacy } from '../src/private/privacy.mjs';
import { createPrivateUi, sealedNotice } from '../src/private/private-ui.mjs';

function make({ trusted = true, leader = null, vast = { unit: null, phase: null } } = {}) {
  const state = {};
  const privacy = createPrivacy({ state });
  const calls = { configured: [], started: [], stopped: 0 };
  const orch = { on: leader !== null, agent: leader || 'claude' };
  const ui = createPrivateUi({
    privacy, isTrusted: trusted,
    listProjects: () => ['alpha', 'beta'],
    currentProject: ctx => ctx.projectKey,
    vast: { snapshot: async () => ({ ...vast, spent: 1.5, budget: 10 }), start: async (ctx, preset) => { calls.started.push(preset); return 'starting'; }, stop: async () => { calls.stopped++; } },
    orchestrator: { enabled: () => orch.on, agent: () => orch.agent, configure: agent => { calls.configured.push(agent); orch.agent = agent; } },
    fallbackAgent: () => 'agy',
    idle: { remaining: () => 12 },
  });
  return { ui, privacy, calls, orch, state };
}
const ctx = projectKey => ({ projectKey, chatId: 1, threadId: 0 });
const buttons = payload => payload.reply_markup.inline_keyboard.flat();
const data = payload => buttons(payload).map(b => b.callback_data);

test('the owner marks the current project private and public from the menu', async () => {
  const { ui, privacy } = make();
  assert.ok(data(await ui.menu(ctx('alpha'))).includes('priv:on'));
  const done = await ui.act(ctx('alpha'), 'priv:on');
  assert.equal(privacy.isPrivate('alpha'), true);
  assert.match(done.toast, /alpha is private/);
  const menu = await ui.menu(ctx('alpha'));
  assert.ok(data(menu).includes('priv:off'));
  assert.match(menu.text, /🔒 alpha/);
  await ui.act(ctx('alpha'), 'priv:off');
  assert.equal(privacy.isPrivate('alpha'), false);
});

test('the shared root cannot be made private', async () => {
  const { ui, privacy } = make();
  assert.ok(!data(await ui.menu(ctx('_root'))).some(x => x === 'priv:on'));
  const result = await ui.act(ctx('_root'), 'priv:on');
  assert.match(result.toast, /Pick a project/);
  assert.deepEqual(privacy.list(), []);
});

test('the cloud grant is an explicit button, shown per private project, and can be revoked', async () => {
  const { ui, privacy } = make();
  privacy.setPrivate('alpha', true);
  let menu = await ui.menu(ctx('beta'));
  const grant = buttons(menu).find(b => b.callback_data.startsWith('priv:g:'));
  assert.match(grant.text, /Allow cloud for alpha/);
  assert.ok(grant.callback_data.length <= 64);
  await ui.act(ctx('beta'), grant.callback_data);
  assert.equal(privacy.cloudAllowed('alpha'), true);
  menu = await ui.menu(ctx('beta'));
  assert.match(menu.text, /cloud allowed/);
  const revoke = buttons(menu).find(b => b.callback_data === grant.callback_data);
  assert.match(revoke.text, /Deny cloud/);
  await ui.act(ctx('beta'), revoke.callback_data);
  assert.equal(privacy.cloudAllowed('alpha'), false);
  assert.match((await ui.act(ctx('beta'), 'priv:g:deadbeef')).toast, /no longer private/);
});

test('private orchestrator mode swaps the leader to Vast and back, remembering the previous agent', async () => {
  const { ui, privacy, calls, orch } = make({ leader: 'claude' });
  assert.match((await ui.menu(ctx('alpha'))).text, /cloud \(claude\)/);
  await ui.act(ctx('alpha'), 'priv:orch');
  assert.deepEqual(calls.configured, ['vast']);
  assert.equal(privacy.returnAgent(), 'claude');
  const menu = await ui.menu(ctx('alpha'));
  assert.match(menu.text, /private \(vast\)/);
  assert.ok(data(menu).includes('priv:cw'));
  await ui.act(ctx('alpha'), 'priv:orch');
  assert.deepEqual(calls.configured, ['vast', 'claude']);
  assert.equal(orch.agent, 'claude');
  assert.equal(privacy.returnAgent(), null);
});

test('private orchestrator mode needs the orchestrator on, and an administrator', async () => {
  const off = make({ leader: null });
  assert.match((await off.ui.act(ctx('alpha'), 'priv:orch')).toast, /orchestrator on first/);
  assert.deepEqual(off.calls.configured, []);
  const guest = make({ leader: 'claude', trusted: false });
  assert.match((await guest.ui.act(ctx('alpha'), 'priv:orch')).toast, /administrator only/);
  assert.deepEqual(guest.calls.configured, []);
});

test('a failed switch to the private orchestrator leaves nothing half-configured', async () => {
  const { ui, privacy, orch } = make({ leader: 'claude' });
  const original = orch.agent;
  const broken = createPrivateUi({ privacy, isTrusted: true, listProjects: () => [], currentProject: () => '_root',
    vast: { snapshot: async () => ({}), start: async () => {}, stop: async () => {} },
    orchestrator: { enabled: () => true, agent: () => original, configure: () => { throw new Error('The orchestrator agent is unavailable.'); } },
    fallbackAgent: () => 'agy', idle: null });
  const result = await broken.act(ctx('x'), 'priv:orch');
  assert.match(result.toast, /unavailable/);
  assert.equal(privacy.returnAgent(), null);
});

test('the owner decides whether the private orchestrator may call cloud agents', async () => {
  const { ui, privacy } = make({ leader: 'vast' });
  assert.equal(privacy.cloudWorkers(), false);
  await ui.act(ctx('alpha'), 'priv:cw');
  assert.equal(privacy.cloudWorkers(), true);
  await ui.act(ctx('alpha'), 'priv:cw');
  assert.equal(privacy.cloudWorkers(), false);
  assert.match((await ui.menu(ctx('alpha'))).text, /may call cloud agents: no/);
});

test('Vast status, start and stop buttons follow the real state of the GPU', async () => {
  const off = make();
  const offMenu = await off.ui.menu(ctx('alpha'));
  assert.match(offMenu.text, /off \(no GPU rented, nothing billing\)/);
  assert.deepEqual(data(offMenu).filter(x => x.startsWith('priv:vs:')), ['priv:vs:coder', 'priv:vs:eco', 'priv:vs:max']);
  await off.ui.act(ctx('alpha'), 'priv:vs:eco');
  assert.deepEqual(off.calls.started, ['eco']);
  const on = make({ vast: { unit: 'coder', phase: 'ready' } });
  const onMenu = await on.ui.menu(ctx('alpha'));
  assert.match(onMenu.text, /ready · coder · \$1.5 \/ \$10 · auto-stop in 12 min/);
  assert.ok(data(onMenu).includes('priv:vstop'));
  await on.ui.act(ctx('alpha'), 'priv:vstop');
  assert.equal(on.calls.stopped, 1);
  const failed = make({ vast: { unit: null, phase: 'failed', error: 'no offers <b>' } });
  assert.match((await failed.ui.menu(ctx('alpha'))).text, /failed to start \(no offers &lt;b&gt;\)/);
});

test('text commands mirror the buttons and reject unknown input', async () => {
  const { ui, privacy } = make({ leader: 'vast' });
  await ui.command(ctx('alpha'), 'on');
  assert.equal(privacy.isPrivate('alpha'), true);
  assert.match((await ui.command(ctx('alpha'), 'allow-cloud')).text, /Cloud agents may now work/);
  assert.equal(privacy.cloudAllowed('alpha'), true);
  await ui.command(ctx('alpha'), 'deny-cloud');
  assert.equal(privacy.cloudAllowed('alpha'), false);
  await ui.command(ctx('alpha'), 'workers on');
  assert.equal(privacy.cloudWorkers(), true);
  assert.match((await ui.command(ctx('beta'), 'allow-cloud')).text, /not private/);
  assert.match((await ui.command(ctx('beta'), 'bogus')).text, /Usage/);
  assert.ok((await ui.command(ctx('beta'), '')).payload.text.includes('Private contour'));
});

test('the refusal for a cloud agent offers Vast or an explicit grant, and escapes the project name', () => {
  const notice = sealedNotice('a<b>');
  assert.match(notice.text, /a&lt;b&gt;/);
  assert.deepEqual(notice.reply_markup.inline_keyboard.flat().map(b => b.callback_data), ['priv:use', 'priv:menu']);
});
