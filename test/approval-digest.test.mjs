import test from 'node:test';
import assert from 'node:assert/strict';
import { createApprovals } from '../src/orchestra/orchestra-approvals.mjs';
import { createApprovalDigest, describe, localClock, recordHash } from '../src/orchestra/approval-digest.mjs';

process.env.ORBIT_LANG = 'en';
const OWNER = 12_345_678;
const HOUR = 3_600_000;

function fixture({ start = Date.UTC(2026, 11, 23, 5, 0) } = {}) {
  let clock = start;
  const s = { generation: 1, chatId: OWNER, threadId: 0 };
  const sent = [], edits = [], dispatched = [], cards = [], moved = [];
  const approvals = createApprovals({ s, owner: OWNER, posts: { publish: async () => ({ message_id: 9 }) }, enabled: () => true, save: () => {}, now: () => clock,
    notify: async () => ({ message_id: 100 + cards.length }), updateCard: async a => cards.push([a.id, a.status]),
    resolve: () => { throw new Error('no sessions'); }, dispatch: async (dest, text) => { dispatched.push(text); return {}; },
    projects: () => ['app', 'site'], getProjectDir: () => null, agents: () => ['claude'], log: () => {} });
  const digest = createApprovalDigest({ s, owner: OWNER, approvals, now: () => clock, save: () => {}, tz: 'UTC', hour: 9, moveCard: async a => moved.push(a.id),
    send: async (chatId, threadId, text, opts) => { sent.push({ text, opts }); return { message_id: 500 + sent.length }; },
    edit: async (chatId, id, card) => edits.push({ id, card }), updateCard: async a => cards.push([a.id, a.status]) });
  const ask = (text, summary, project = 'app') => approvals.request({ project, agent: 'claude', id: null }, text, summary);
  return { s, approvals, digest, sent, edits, dispatched, cards, moved, ask, advance: ms => { clock += ms; }, at: () => clock };
}

test('the summary must declare every action the task text asks for to be in "accept all"', () => {
  assert.equal(describe({ text: 'deploy to prod', summary: 'Deploy app to prod' }).ready, true);
  const hidden = describe({ text: 'run the tests, then restart the gateway service', summary: 'Run tests' });
  assert.equal(hidden.ready, false);
  assert.deepEqual(hidden.hidden, ['restart']);
  assert.equal(describe({ kind: 'post', text: 'x', summary: 'Publish' }).ready, false);
});

test('accept all approves exactly the rendered, unchanged records and reports each outcome', async () => {
  const h = fixture();
  const a = await h.ask('deploy to prod', 'Deploy app to prod');
  const b = await h.ask('merge the PR', 'Merge the PR into main', 'site');
  const hidden = await h.ask('run tests, then restart the gateway service', 'Run tests');
  const d = await h.digest.sendDigest('manual');
  assert.equal(d.items.length, 2);
  assert.match(h.sent[0].text, /Waiting for you: 3/);
  assert.match(h.sent[0].text, /also asks for: restart/);
  const button = h.sent[0].opts.reply_markup.inline_keyboard[0][0];
  assert.equal(button.callback_data, `orch:dg:all:${d.id}`);
  assert.ok(Buffer.byteLength(button.callback_data) <= 64);
  // Added after the list was sent: not part of the batch.
  const late = await h.ask('push the branch', 'Push branch to origin');
  const result = await h.digest.decideAll(d.id, OWNER);
  assert.equal(result.changed, true);
  assert.deepEqual(result.record.results.map(r => r.status), ['approved', 'approved']);
  assert.deepEqual(h.dispatched, ['deploy to prod', 'merge the PR']);
  assert.equal(h.approvals.get(hidden.id).status, 'pending');
  assert.equal(h.approvals.get(late.id).status, 'pending');
  assert.deepEqual(h.cards.filter(([id]) => id === a.id || id === b.id).map(x => x[1]), ['approved', 'approved']);
  // A double tap does nothing.
  assert.equal((await h.digest.decideAll(d.id, OWNER)).changed, false);
  assert.equal(h.dispatched.length, 2);
});

test('a record decided or changed after rendering is skipped, never re-approved', async () => {
  const h = fixture();
  const a = await h.ask('deploy to prod', 'Deploy app to prod');
  const b = await h.ask('deploy the site to prod', 'Deploy site to prod', 'site');
  const d = await h.digest.sendDigest('manual');
  await h.approvals.decide(a.id, false, OWNER);
  // Hash covers the content: a mutated record (any field) no longer matches the manifest.
  h.approvals.get(b.id).meta = { model: 'other' };
  const { record } = await h.digest.decideAll(d.id, OWNER);
  assert.match(record.results[0].status, /decided elsewhere/);
  assert.match(record.results[1].status, /changed after/);
  assert.equal(h.dispatched.length, 0);
  assert.notEqual(recordHash({ id: 'x', text: 'a' }), recordHash({ id: 'x', text: 'b' }));
});

test('only the owner decides; voice cannot accept a batch; restart mid-batch is not replayed', async () => {
  const h = fixture();
  await h.ask('deploy to prod', 'Deploy app to prod');
  const d = await h.digest.sendDigest('manual');
  await assert.rejects(h.digest.decideAll(d.id, 999), /Owner only/);
  await assert.rejects(h.digest.decideAll(d.id, OWNER, 'voice'), /button/);
  d.status = 'deciding';
  const again = createApprovalDigest({ s: h.s, owner: OWNER, approvals: h.approvals, now: h.at, save: () => {}, send: async () => ({}), edit: async () => {} });
  assert.equal(again.state().digests.find(x => x.id === d.id).status, 'failed');
  assert.equal((await again.decideAll(d.id, OWNER)).changed, false);
  assert.equal(h.dispatched.length, 0);
});

test('posts are listed but never in the batch', async () => {
  const h = fixture();
  await h.approvals.requestPost({ channel: '@demo_channel', previewId: 5, text: 'Hello' });
  const d = await h.digest.sendDigest('manual');
  assert.equal(d.items.length, 0);
  assert.match(h.sent[0].text, /a post: open its card/);
  assert.equal(h.sent[0].opts.reply_markup.inline_keyboard[0][0].callback_data, 'orch:requests:0');
});

test('morning digest once a day, reminders spaced, capped and quiet at night; a new list retires the old one', async () => {
  const h = fixture({ start: Date.UTC(2026, 11, 23, 7, 0) });
  assert.equal(await h.digest.tick(), null, 'nothing open');
  await h.ask('deploy to prod', 'Deploy app to prod');
  assert.equal(await h.digest.tick(), null, 'before the morning hour, button is fresh');
  h.advance(2 * HOUR); // 09:00
  const morning = await h.digest.tick();
  assert.equal(morning.reason, 'morning');
  assert.equal(await h.digest.tick(), null, 'once per day');
  h.advance(5 * HOUR); // 14:00, button 7 h old, last list 5 h ago
  assert.equal(await h.digest.tick(), null);
  h.advance(HOUR); // 15:00
  const reminder = await h.digest.tick();
  assert.equal(reminder.reason, 'reminder');
  assert.ok(h.edits.some(e => e.id === morning.messageId && /outdated/.test(e.card.text)));
  h.advance(6 * HOUR); // 21:00
  assert.equal((await h.digest.tick())?.reason, 'reminder');
  h.advance(3 * HOUR); // 00:00 next day: quiet hours, the 24 h button expired anyway
  assert.equal(await h.digest.tick(), null);
});

test('expired cards are marked and swept once, so their buttons disappear', async () => {
  const h = fixture();
  const a = await h.ask('deploy to prod', 'Deploy app to prod');
  h.advance(25 * HOUR);
  assert.equal(await h.approvals.sweep(), 1);
  assert.deepEqual(h.cards.at(-1), [a.id, 'expired']);
  assert.equal(await h.approvals.sweep(), 0);
});

test('local clock follows the configured time zone', () => {
  assert.deepEqual(localClock(Date.UTC(2026, 11, 23, 22, 30), 'Europe/Moscow'), { day: '2026-12-24', hour: 1 });
});

test('one card: "confirm all" skips the forbidden class, which keeps its own buttons; listed cards give theirs up', async () => {
  const h = fixture();
  const a = await h.ask('deploy to prod', 'Deploy app to prod');
  const money = await h.ask('transfer 100 USDT to the partner', 'Transfer 100 USDT to the partner', 'site');
  const d = await h.digest.sendDigest('asked');
  assert.deepEqual(d.items.map(i => i.id), [a.id]);
  assert.match(h.sent[0].text, /not in “all” \(money going out\)/);
  const buttons = h.sent[0].opts.reply_markup.inline_keyboard.flat().map(x => x.callback_data);
  assert.ok(buttons.includes(`orch:dg:y:${d.id}:1`) && !buttons.includes(`orch:dg:y:${d.id}:0`));
  assert.deepEqual(h.moved, [a.id, money.id]);
  const all = await h.digest.decideAll(d.id, OWNER);
  assert.equal(h.approvals.get(money.id).status, 'pending');
  assert.match(all.card.text, /Still waiting for you/);
  // The line left over is decided on the same card; a second press does nothing.
  const one = await h.digest.decideOne(d.id, 1, true, OWNER);
  assert.equal(one.changed, true);
  assert.equal(h.approvals.get(money.id).status, 'approved');
  assert.equal((await h.digest.decideOne(d.id, 1, true, OWNER)).changed, false);
  assert.equal(h.dispatched.length, 2);
  await assert.rejects(h.digest.decideOne(d.id, 1, true, 999), /Owner only/);
});

test('no dead buttons: a repeated press keeps what is left, expiry and a new term take buttons away', async () => {
  const h = fixture();
  await h.ask('deploy to prod', 'Deploy app to prod');
  const money = await h.ask('transfer 100 USDT to the partner', 'Transfer 100 USDT to the partner', 'site');
  const d = await h.digest.sendDigest('asked');
  await h.digest.decideAll(d.id, OWNER);
  // The second tap on "Confirm all" shows the same card, with the button of what still waits.
  assert.equal((await h.digest.decideAll(d.id, OWNER)).changed, false);
  const kept = h.digest.cardOf(d.id).reply_markup.inline_keyboard.flat().map(x => x.callback_data);
  assert.ok(kept.includes(`orch:dg:y:${d.id}:1`), kept.join());
  // Its card was moved down before: the expired request still redraws the list.
  const record = h.approvals.get(money.id);
  delete record.cardId;
  record.pastCards = [{ chatId: OWNER, id: 7 }];
  h.advance(25 * HOUR);
  await h.approvals.sweep();
  assert.ok(h.cards.some(([id, status]) => id === money.id && status === 'expired'));
  await h.digest.redraw(money.id);
  assert.ok(!JSON.stringify(h.edits.at(-1).card.reply_markup || {}).includes('orch:dg:'));
});

test('a list of an earlier term loses its buttons; a list opened one by one is not written over', async () => {
  const h = fixture();
  const a = await h.ask('deploy to prod', 'Deploy app to prod');
  await h.digest.sendDigest('asked');
  h.s.generation = 2;
  await h.digest.redraw(a.id);
  assert.match(h.edits.at(-1).card.text, /outdated/);
  assert.ok(!JSON.stringify(h.edits.at(-1).card.reply_markup || {}).includes('orch:dg:'));
  h.s.generation = 1;
  const b = await h.ask('merge the PR', 'Merge the PR into main', 'site');
  const d = await h.digest.sendDigest('asked');
  h.digest.release(OWNER, d.messageId);
  const before = h.edits.length;
  await h.digest.redraw(b.id);
  assert.equal(h.edits.length, before);
});
