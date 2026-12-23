import test from 'node:test';
import assert from 'node:assert/strict';
import { createApprovals } from '../src/orchestra/orchestra-approvals.mjs';
import { approvalProvider, createChatActions } from '../src/miniapp/chat-actions.mjs';

function fixture(extra = {}) {
  const s = { generation: 'g1', chatId: 1, threadId: 2, approvals: [] };
  let clock = 1_000_000, on = true;
  const dispatched = [];
  const approvals = createApprovals({
    s, owner: 7, enabled: () => on, save() {}, now: () => clock, notify: async () => ({ message_id: 5 }),
    resolve: () => ({ agent: 'agy', project: 'demo', id: null }), dispatch: async (dest, text, meta) => { dispatched.push({ dest, text, meta }); return {}; },
    projects: () => ['demo'], agents: () => ['agy'], log() {}, ...extra,
  });
  const decide = (id, approve) => approvals.decide(id, approve, 7, 'miniapp');
  const actions = createChatActions({ providers: [approvalProvider({ approvals, decide, enabled: () => on })] });
  const ask = (summary = 'Deploy demo to production from main') =>
    approvals.request({ project: 'demo', agent: 'agy', id: 'conv-1' }, 'Run the deploy script for demo', summary, { automatic: true });
  return { approvals, actions, dispatched, ask, s, off: () => { on = false; }, tick: ms => { clock += ms; } };
}
const button = (card, id) => card.buttons.find(b => b.id === id);

test('a pending approval becomes one card with confirm, reject and navigation buttons showing the exact action text', async () => {
  const f = fixture();
  await f.ask();
  const { cards } = f.actions.cards();
  assert.equal(cards.length, 1);
  const [card] = cards;
  assert.equal(card.summary, 'Deploy demo to production from main');
  assert.equal(card.detail, 'Run the deploy script for demo');
  assert.deepEqual(card.buttons.map(b => [b.id, b.kind]), [['yes', 'decide'], ['no', 'decide'], ['session', 'nav']]);
  assert.deepEqual(button(card, 'session').nav, { type: 'session', project: 'demo', agent: 'agy', conv: 'conv-1' });
  assert.equal(f.actions.cards().cards[0].revision, card.revision); // stable between polls
});

test('confirming from the chat goes through the approval path once and the card shows the result', async () => {
  const f = fixture();
  const request = await f.ask();
  const [card] = f.actions.cards().cards;
  const { card: after } = await f.actions.run({ card: card.id, button: 'yes', revision: card.revision });
  assert.equal(after.status, 'approved');
  assert.deepEqual(after.buttons.map(b => b.id), ['session']);
  assert.equal(f.dispatched.length, 1);
  assert.equal(f.dispatched[0].meta.ownerApproval.id, request.id);
  assert.equal(f.dispatched[0].meta.ownerApproval.summary, 'Deploy demo to production from main');
  // A second tap (double click, stale screen) cannot approve again.
  await assert.rejects(f.actions.run({ card: card.id, button: 'yes', revision: card.revision }), e => e.status === 409 || e.status === 400);
  assert.equal(f.dispatched.length, 1);
});

test('rejecting never launches anything', async () => {
  const f = fixture();
  await f.ask();
  const [card] = f.actions.cards().cards;
  const { card: after } = await f.actions.run({ card: card.id, button: 'no', revision: card.revision });
  assert.equal(after.status, 'rejected');
  assert.equal(f.dispatched.length, 0);
});

test('a decision is bound to the text the owner saw; a changed request needs a new look', async () => {
  const f = fixture();
  await f.ask();
  const [card] = f.actions.cards().cards;
  f.s.approvals[0].text = 'Run the deploy script for demo AND drop the database'; // the displayed task changed
  const fresh = f.actions.cards().cards[0];
  assert.notEqual(fresh.revision, card.revision);
  await assert.rejects(f.actions.run({ card: card.id, button: 'yes', revision: card.revision }), e => e.status === 409);
  assert.equal(f.dispatched.length, 0);
  assert.equal(f.s.approvals[0].status, 'pending');
});

test('a channel post card shows the whole post and its cover, and the decision covers all of it', () => {
  const text = 'a'.repeat(2400) + ' the tail with a link';
  const cardOf = extra => approvalProvider({ approvals: { list: () => [{ id: 'p1', kind: 'post', status: 'pending', summary: 'Post to the channel', channel: '@demo_channel', text, ...extra }] }, decide() {} }).cards()[0];
  const card = cardOf({ coverHash: 'h1' });
  assert.ok(card.detail.endsWith('the tail with a link'));
  assert.match(card.summary, /with photo/);
  assert.doesNotMatch(cardOf().summary, /with photo/);
  assert.equal(new Set([card, cardOf(), cardOf({ coverHash: 'h2' }), cardOf({ coverHash: 'h1', text: text + '!' }), cardOf({ coverHash: 'h1', format: 'markdown' })].map(c => c.revision)).size, 5);
});

test('only buttons the card offers can run: no navigation kinds, unknown buttons, cards or missing fields', async () => {
  const f = fixture();
  await f.ask();
  const [card] = f.actions.cards().cards;
  for (const body of [
    { card: card.id, button: 'session', revision: card.revision },
    { card: card.id, button: 'delete', revision: card.revision },
    { card: 'approval:' + 'a'.repeat(20), button: 'yes', revision: card.revision },
    { card: card.id, revision: card.revision },
    {}, undefined,
  ]) await assert.rejects(f.actions.run(body), e => [400, 404].includes(e.status), JSON.stringify(body));
  assert.equal(f.dispatched.length, 0);
});

test('expired and disabled orchestration give no live buttons', async () => {
  const f = fixture();
  await f.ask();
  const [card] = f.actions.cards().cards;
  f.tick(25 * 3600000); // past the 24 h lifetime
  const old = f.actions.cards().cards;
  assert.ok(old.every(c => c.buttons.every(b => b.kind !== 'decide')));
  await assert.rejects(f.actions.run({ card: card.id, button: 'yes', revision: card.revision }), e => [400, 404, 409].includes(e.status));
  f.off();
  assert.deepEqual(f.actions.cards().cards, []);
  assert.equal(f.dispatched.length, 0);
});

test('a decided card is still listed briefly as a result, with a failure reason that is never empty', async () => {
  const f = fixture({ dispatch: async () => { throw Object.assign(new Error(''), {}); } });
  await f.ask();
  const [card] = f.actions.cards().cards;
  const { card: after } = await f.actions.run({ card: card.id, button: 'yes', revision: card.revision });
  assert.equal(after.status, 'failed');
  assert.ok(after.error && after.error !== 'undefined');
  assert.equal(f.actions.cards().cards[0].status, 'failed');
});
