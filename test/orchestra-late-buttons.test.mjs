// Buttons the bot sends by itself are pressed whenever the owner gets to them: after a restart, under another leader.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connectOrchestra } from '../src/orchestra/orchestra-bot.mjs';

process.env.ORBIT_LANG = 'en';
const owner = 42;
const PROJECT = 'a-project-with-a-rather-long-folder-name-that-would-not-fit-a-button';

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'late-'));
  const state = { onboarding: { step: 'done' }, contexts: {}, jobs: {}, history: {} };
  const dm = { chatId: owner, threadId: 0, projectKey: PROJECT, agentId: 'a', convId: 'main' };
  const f = { state, dm, sent: [], view: null, started: [] };
  f.boot = () => {
    f.api?.close();
    f.api = connectOrchestra({ state, dir, owner, save() {}, getCtx: () => dm, getJobKey: c => `topic:${c.chatId}`, getProjectDir: () => null,
      registry: { list: () => ['a', 'b'].map(id => ({ id, resolvedBin: true })) }, trusted: false, listProjects: () => [PROJECT], activeJobs: new Map(),
      enqueueTask: (ctx, data) => { f.started.push(data); return { queued: false }; }, stopJob: () => true,
      tgSend: async (chatId, threadId, text, opts) => { f.sent.push({ text, reply_markup: opts?.reply_markup }); return { message_id: f.sent.length }; } });
  };
  f.switchTo = agent => f.api.configure({ chatId: owner, threadId: 0, agent });
  f.press = async (screen, label, actor = owner, ctx = dm) => {
    const button = screen.reply_markup.inline_keyboard.flat().find(b => b.text.includes(label));
    assert.ok(button, `no button ${label}`);
    assert.ok(Buffer.byteLength(button.callback_data) <= 64, button.callback_data);
    f.view = null;
    await f.api.callback(ctx, button.callback_data, view => { f.view = view; }, actor, 5);
    return f.view;
  };
  // The orchestrator proposes a decision: the bot sends the notice with its buttons.
  f.propose = async () => {
    f.sent.length = 0;
    await f.api.tool({ leader: true, generation: state.orchestra.generation, chatId: owner, threadId: 0 },
      { action: 'ruling', op: 'add', project: PROJECT, text: 'keep the old checkout', subject: 'checkout' });
    await new Promise(resolve => setImmediate(resolve));
    return f.sent.find(x => /proposes decision/.test(x.text));
  };
  f.ruling = () => f.api.cards.ruling(1);
  t.after(() => { f.api.close(); rmSync(dir, { recursive: true, force: true }); });
  f.boot();
  f.switchTo('a');
  return f;
}

const changes = {
  'a restart': f => f.boot(),
  'a leader switch': f => f.switchTo('b'),
  'a switch there and back, then a restart': f => { f.switchTo('b'); f.switchTo('a'); f.boot(); },
  'other screens': f => { for (let i = 0; i < 600; i++) f.api.menu(f.dm); },
};

for (const [name, change] of Object.entries(changes)) {
  test(`Confirm under a decision notice works after ${name}`, async t => {
    const f = setup(t);
    const notice = await f.propose();
    change(f);
    const view = await f.press(notice, 'Confirm');
    assert.equal(f.ruling().state, 'active');
    assert.match(view.text, /Decision #1: active/);
  });
}

test('only the owner presses; a repeated or late press shows the current state and changes nothing', async t => {
  const f = setup(t);
  const notice = await f.propose();
  f.boot();
  assert.equal(await f.press(notice, 'Confirm', 7), null);
  assert.equal(await f.press(notice, 'Confirm', owner, { ...f.dm, chatId: -100777 }), null, 'the owner in another chat');
  assert.equal(f.ruling().state, 'proposed');
  await f.press(notice, 'Confirm');
  const again = await f.press(notice, 'Confirm');
  assert.match(again.text, /Decision #1: active/);
  assert.doesNotMatch(again.text, /outdated|Only a proposed/);
  const lateReject = await f.press(notice, 'Reject');
  assert.equal(f.ruling().state, 'active', 'an old Reject does not undo a confirmed decision');
  assert.match(lateReject.text, /Decision #1: active/);
});

test('Reject, the buttons of the resulting page and Card work after a restart', async t => {
  const f = setup(t);
  const notice = await f.propose();
  f.boot();
  const rejected = await f.press(notice, 'Reject');
  assert.equal(f.ruling().state, 'revoked');
  f.boot();
  await f.press(rejected, 'Restore');
  assert.equal(f.ruling().state, 'active');
  f.boot();
  const card = await f.press(notice, 'Card');
  assert.match(card.text, /a-project-with-a-rather-long-folder-name.* · card/);
  f.boot();
  assert.match((await f.press(card, 'Decisions')).text, /keep the old checkout/);
});

test('a switched-off orchestrator says so and leaves the decision alone', async t => {
  const f = setup(t);
  const notice = await f.propose();
  f.api.disable();
  const view = await f.press(notice, 'Confirm');
  assert.match(view.text, /The orchestrator is off/);
  assert.equal(f.ruling().state, 'proposed');
});

test('an outdated menu screen opens a fresh menu and does not run its action', async t => {
  for (const change of [f => f.boot(), f => f.switchTo('b')]) {
    const f = setup(t);
    const menu = f.api.menu(f.dm);
    const stop = await f.press(menu, 'Stop');
    change(f);
    const view = await f.press(stop, 'Yes, stop');
    assert.equal(f.api.enabled(), true);
    assert.match(view.text, /outdated, nothing was done[\s\S]*Orchestrator on/);
    await f.press(view, 'Agent');
    assert.match(f.view.text, /Pick the leader/);
  }
});

test('an approval card closed by a leader switch shows its state and starts nothing', async t => {
  const f = setup(t);
  f.sent.length = 0;
  await f.api.tool({ leader: true, generation: f.state.orchestra.generation, chatId: owner, threadId: 0 },
    { action: 'delegate', project: PROJECT, agent: 'a', text: 'Push the branch', approval: 'push the branch' });
  const card = f.sent.find(x => /Awaiting a decision/.test(x.text));
  f.switchTo('b');
  f.boot();
  assert.equal(await f.press(card, 'Confirm', 7), null);
  const view = await f.press(card, 'Confirm');
  assert.match(view.text, /Cancelled[\s\S]*push the branch/);
  assert.equal(f.started.length, 0);
  f.api.disable();
  assert.match((await f.press(card, 'Confirm')).text, /Cancelled/);
});
