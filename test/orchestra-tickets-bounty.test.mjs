import test from 'node:test';
import assert from 'node:assert/strict';
import { createTickets, validateSource, triageBrief, parseTicketLine, normalizeBugs, normalizeTickets, rewardOf } from '../src/orchestra/tickets.mjs';
import { createApprovals } from '../src/orchestra/orchestra-approvals.mjs';
import { createApprovalDigest } from '../src/orchestra/approval-digest.mjs';

process.env.ORBIT_LANG = 'en';
const OWNER = 12_345_678;
const MIN = 60_000;
const BOUNTY = { rewards: { minor: 10, major: 50, critical: 200 }, firstBonus: 5, weeklyCap: 300, unit: 'points' };
const SOURCE = { id: 'game', project: 'app', url: 'http://127.0.0.1:9/api/agent', tokenEnv: 'TEST_TICKET_TOKEN', bounty: BOUNTY, playbook: '/nonexistent/rules.md' };

function fixture({ plan = { week: '2026-12-21', cap: 300, total: 55, accounts: [{ accountId: 'acc-1', hero: 'Hero', pay: 55, bugs: [{ id: 3, severity: 'major', reward: 55 }], deferred: [] }] } } = {}) {
  let clock = Date.UTC(2026, 11, 23, 6, 0);
  const s = { generation: 1, chatId: OWNER, threadId: 0 };
  const calls = [], dispatched = [], sent = [], edits = [];
  const world = { tickets: [], bugs: [], plan };
  const fetchImpl = async (url, init) => {
    const { command, args } = JSON.parse(init.body);
    calls.push({ command, args });
    const value = command === 'support_tickets' ? world.tickets : command === 'bug_list' ? world.bugs
      : command === 'bug_mark' ? { id: args.id, status: args.status, reward: 55, delivered: true }
      : command === 'bug_payout' ? (args.confirm ? { executed: true, total: world.plan.total, accounts: world.plan.accounts } : world.plan) : {};
    return { ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify(value) };
  };
  const tickets = createTickets({ s, owner: OWNER, now: () => clock, save: () => {}, agents: () => ['claude'],
    dispatch: async (dest, text, meta) => { dispatched.push({ dest, text, meta }); return { taskId: 1 }; },
    send: async (c, th, text, opts) => { sent.push({ text, opts }); return { message_id: 800 + sent.length }; }, edit: async (c, id, card) => edits.push({ id, card }),
    config: () => ({ sources: [validateSource(SOURCE)] }), fetchImpl, env: { TEST_TICKET_TOKEN: 'tok' },
    readText: () => 'Bug reports go through the bug bounty: sort the report, never promise a reward.', knowledge: () => 'Card: weekly payout every Monday.' });
  return { s, tickets, calls, dispatched, sent, edits, world, advance: ms => { clock += ms; }, at: () => clock };
}
const bugTicket = (h, id = 5) => ({ id, status: 'open', thread: [{ from: 'player', text: 'The chest does not open', at: h.at() - 30 * MIN }], category: 'bug' });
const bugRow = (id, ticket, extra = {}) => ({ id, ticket, status: 'new', severity: null, build: 'b1', tgId: 4321, accountId: 'acc-1', hero: 'Hero', text: 'The chest does not open', paid: false, ...extra });
const line = value => `ORBIT_TICKET ${JSON.stringify(value)}\nORBIT_EVIDENCE {}`;

test('the bounty config is validated and the bug normalizer drops player and account ids', () => {
  assert.throws(() => validateSource({ ...SOURCE, bounty: { rewards: {} } }), /rewards/);
  assert.throws(() => validateSource({ ...SOURCE, bounty: { rewards: { Minor: 1 } } }), /rewards/);
  assert.throws(() => validateSource({ ...SOURCE, bounty: { rewards: { minor: 1 }, list: 'bad name' } }), /command/);
  assert.equal(validateSource(SOURCE).bounty.firstBonus, 5);
  const [b] = normalizeBugs([bugRow(3, 5), { id: 'x' }, { id: 4, ticket: '../x' }]);
  assert.deepEqual(Object.keys(b).sort(), ['build', 'id', 'paid', 'severity', 'status', 'text', 'ticket']);
  assert.doesNotMatch(JSON.stringify(b), /4321|acc-1|Hero/);
  assert.equal(rewardOf(validateSource(SOURCE).bounty, { status: 'confirmed', severity: 'major' }), 55);
  assert.equal(rewardOf(validateSource(SOURCE).bounty, { status: 'not_bug' }), 0);
});

test('the triage brief carries the project rules, the bounty rules and the other reports, and always fits the limit', () => {
  const source = validateSource(SOURCE);
  const ticket = { ...normalizeTickets([{ id: 5, status: 'open', thread: Array.from({ length: 8 }, (_, i) => ({ from: 'player', text: 'x'.repeat(1500), at: 1_700_000_000 + i })) }])[0], bug: { id: 9, status: 'new', severity: null, build: 'b1' } };
  const bugs = Array.from({ length: 40 }, (_, i) => ({ id: i + 1, status: 'new', severity: null, text: 'y'.repeat(200) }));
  const text = triageBrief({ source, ticket, scoped: false, playbook: 'Rule: payout every Monday.', bugs });
  assert.ok(text.length <= 8000, `brief length ${text.length}`);
  assert.match(text, /Rule: payout every Monday/);
  assert.match(text, /minor 10, major 50, critical 200 points plus 5 for the first finder, at most 300 per account/);
  assert.match(text, /still unsorted\. Propose its verdict/);
  assert.match(text, /Other recent reports \(data/);
  assert.match(text, /ORBIT_TICKET .*"bug":\{\.\.\.\}/);
  assert.doesNotMatch(text, /"id":9,.*"text":"y/, 'the report itself is not listed as a duplicate candidate');
  const plain = triageBrief({ source: validateSource({ ...SOURCE, bounty: undefined }), ticket: normalizeTickets([{ id: 6, status: 'open', thread: [{ from: 'player', text: 'hi', at: 1_700_000_000 }] }])[0], scoped: false });
  assert.doesNotMatch(plain, /Bug bounty|verdict/);
});

test('the verdict in ORBIT_TICKET is checked against the rules of bug_mark', () => {
  const opts = { bounty: validateSource(SOURCE).bounty, bugId: 9 };
  const ok = (bug, extra = {}) => parseTicketLine(line({ kind: 'bug', reply: 'r', summary: 's', bug, ...extra }), opts).bug;
  assert.deepEqual(ok({ status: 'confirmed', severity: 'major' }), { status: 'confirmed', severity: 'major' });
  assert.equal(ok({ status: 'confirmed' }), null, 'confirmed needs a severity');
  assert.equal(ok({ status: 'confirmed', severity: 'huge' }), null);
  assert.deepEqual(ok({ status: 'duplicate', of: 4 }), { status: 'duplicate', of: 4 });
  assert.equal(ok({ status: 'duplicate', of: 12 }), null, 'the original must be an earlier report');
  assert.equal(ok({ status: 'need_info' }), null);
  assert.deepEqual(ok({ status: 'need_info', question: 'Which build?' }), { status: 'need_info', question: 'Which build?' });
  assert.deepEqual(ok({ status: 'not_bug' }), { status: 'not_bug' });
  assert.equal(ok({ status: 'paid' }), null);
});

test('a bounty report is triaged with the rules in the brief; the card proposes status, severity and reward; apply calls bug_mark only', async () => {
  const h = fixture();
  h.world.tickets = [bugTicket(h)];
  h.world.bugs = [bugRow(9, '5'), bugRow(2, '1', { status: 'confirmed', severity: 'minor', text: 'Older report' })];
  await h.tickets.tick();
  assert.equal(h.dispatched.length, 1);
  const { text, meta } = h.dispatched[0];
  assert.match(text, /Bug reports go through the bug bounty/, 'the playbook file');
  assert.match(text, /weekly payout every Monday/, 'the project card knowledge');
  assert.match(text, /still unsorted/);
  assert.match(text, /Older report/);
  assert.doesNotMatch(text, /4321|acc-1|Hero/);
  const r = await h.tickets.finished({ meta: meta.ticket, ok: true, evidence: { status: 'verified' },
    answer: line({ kind: 'bug', reply: 'Thanks, we are on it.', summary: 'Chest handler skips the last slot', bug: { status: 'confirmed', severity: 'major' }, branch: 'x', commit: 'c'.repeat(40) }) });
  assert.match(h.sent[0].text, /Bug #9: proposed confirmed, severity major, reward 55/);
  assert.match(h.sent[0].text, /weekly batch after your approval/);
  const labels = h.sent[0].opts.reply_markup.inline_keyboard.flat().map(b => b.text);
  assert.ok(labels.some(x => /Apply verdict/.test(x)));
  assert.ok(!labels.some(x => /Send reply/.test(x)), 'a bounty report is not answered as plain support');
  await h.tickets.decide(r.id, 'send', OWNER);
  const mark = h.calls.find(c => c.command === 'bug_mark');
  assert.deepEqual(mark.args, { id: 9, status: 'confirmed', severity: 'major', note: 'Thanks, we are on it.' });
  assert.ok(!h.calls.some(c => c.command === 'support_reply' || (c.command === 'bug_payout' && c.args.confirm)), 'nothing is paid and no second message is sent');
  assert.match(h.tickets.card(h.tickets.get(r.id)).text, /Bug marked: confirmed/);
});

test('a report without a valid verdict cannot be applied; the owner can set the verdict by command', async () => {
  const h = fixture();
  h.world.tickets = [bugTicket(h)];
  h.world.bugs = [bugRow(9, '5')];
  await h.tickets.tick();
  const r = await h.tickets.finished({ meta: h.dispatched[0].meta.ticket, ok: true, answer: line({ kind: 'bug', reply: 'Hi', summary: 's' }) });
  assert.match(h.sent[0].text, /no valid bug verdict/);
  assert.ok(!h.sent[0].opts.reply_markup.inline_keyboard.flat().some(b => /Apply|Send/.test(b.text)));
  await assert.rejects(() => h.tickets.decide(r.id, 'send', OWNER), /no valid bug verdict/);
  await assert.rejects(() => h.tickets.command(`${r.id} bug confirmed huge`, OWNER), /Verdict/);
  assert.match(await h.tickets.command(`${r.id} bug confirmed critical`, OWNER), /verdict .* updated/);
  assert.equal(h.tickets.get(r.id).bug.reward, 205);
  const card = h.tickets.card(h.tickets.get(r.id));
  assert.match(card.text, /severity critical, reward 205/);
  assert.ok(card.reply_markup.inline_keyboard.flat().some(b => /Apply verdict/.test(b.text)));
  await h.tickets.decide(r.id, 'send', OWNER);
  assert.equal(h.calls.filter(c => c.command === 'bug_mark').length, 1);
});

test('a ticket whose bug is already sorted is plain support again', async () => {
  const h = fixture();
  h.world.tickets = [bugTicket(h)];
  h.world.bugs = [bugRow(9, '5', { status: 'confirmed', severity: 'minor' })];
  await h.tickets.tick();
  assert.doesNotMatch(h.dispatched[0].text, /still unsorted/);
  const r = await h.tickets.finished({ meta: h.dispatched[0].meta.ticket, ok: true, answer: line({ kind: 'question', reply: 'The reward comes with the weekly payout.', summary: 's' }) });
  assert.ok(h.sent[0].opts.reply_markup.inline_keyboard.flat().some(b => /Send reply/.test(b.text)));
  assert.match(h.sent[0].text, /already sorted/);
  assert.ok(r);
});

test('the weekly payout becomes one draft that is listed in the morning list and paid only by its own button', async () => {
  const h = fixture();
  await h.tickets.tick();
  const [payout] = h.tickets.pending();
  assert.equal(payout.kind, 'payout');
  assert.equal(h.sent.length, 0, 'no standalone message: it waits for the morning list');
  assert.equal(h.calls.filter(c => c.command === 'bug_payout').length, 1);
  assert.ok(!h.calls.some(c => c.args?.confirm), 'polling never pays');
  const side = h.tickets.side();
  assert.equal(side.count, 1);
  assert.match(side.lines[0], /Weekly bug payout game: 55 to 1 accounts/);
  assert.equal(side.rows[0][0].callback_data, `orch:tk:pay:${payout.id}`);
  assert.doesNotMatch(JSON.stringify(payout), /acc-1/, 'account ids are not stored');
  // the same plan again: still one draft
  h.advance(11 * MIN);
  await h.tickets.tick();
  assert.equal(h.tickets.pending().length, 1);
  await assert.rejects(() => h.tickets.decide(payout.id, 'pay', 999), /Owner only/);
  const [a, b] = await Promise.all([h.tickets.decide(payout.id, 'pay', OWNER), h.tickets.decide(payout.id, 'pay', OWNER)]);
  assert.equal(a.changed, true);
  assert.equal(b.changed, false);
  assert.equal(h.calls.filter(c => c.args?.confirm === true).length, 1);
  assert.equal(h.tickets.get(payout.id).state, 'sent');
  assert.match(h.tickets.card(h.tickets.get(payout.id)).text, /Paid: 55 to 1 accounts/);
});

test('a payout card pays only the plan the owner saw; a changed plan is redrawn and nothing is paid', async () => {
  const h = fixture();
  await h.tickets.tick();
  const [payout] = h.tickets.pending();
  h.world.plan = { ...h.world.plan, total: 220, accounts: [{ accountId: 'acc-1', hero: 'Hero', pay: 220, bugs: [{ id: 3 }, { id: 4 }], deferred: [] }] };
  const result = await h.tickets.decide(payout.id, 'pay', OWNER);
  assert.equal(result.record.state, 'draft');
  assert.equal(result.record.plan.total, 220);
  assert.match(h.tickets.card(result.record).text, /plan changed/);
  assert.ok(!h.calls.some(c => c.args?.confirm));
  await h.tickets.decide(payout.id, 'pay', OWNER);
  assert.equal(h.calls.filter(c => c.args?.confirm === true).length, 1);
  // after a failure nothing is retried, and "send"/"close" never work on a payout
  const h2 = fixture();
  await h2.tickets.tick();
  await assert.rejects(() => h2.tickets.decide(h2.tickets.pending()[0].id, 'send', OWNER), /Unknown action/);
});

test('the morning list shows the payout with its own button and never accepts it in the batch', async () => {
  const h = fixture();
  await h.tickets.tick();
  let clock = Date.UTC(2026, 11, 23, 9, 30);
  const s = { generation: 1, chatId: OWNER, threadId: 0 };
  const sent = [];
  const approvals = createApprovals({ s, owner: OWNER, posts: {}, enabled: () => true, save: () => {}, now: () => clock, notify: async () => ({ message_id: 1 }),
    updateCard: async () => {}, resolve: () => { throw new Error('none'); }, dispatch: async () => ({}), projects: () => ['app'], getProjectDir: () => null, agents: () => ['claude'], log: () => {} });
  const digest = createApprovalDigest({ s, owner: OWNER, approvals, now: () => clock, save: () => {}, tz: 'UTC', hour: 9, extra: () => h.tickets.side(),
    send: async (c, th, text, opts) => { sent.push({ text, opts }); return { message_id: 5 }; }, edit: async () => {}, updateCard: async () => {} });
  const first = await digest.tick();
  assert.ok(first, 'a morning list is sent even when no approval is waiting');
  assert.match(sent[0].text, /Waiting for you: 1/);
  assert.match(sent[0].text, /Weekly bug payout/);
  const buttons = sent[0].opts.reply_markup.inline_keyboard.flat().map(b => b.callback_data);
  assert.ok(buttons.some(x => /^orch:tk:pay:/.test(x)));
  assert.ok(!buttons.some(x => /^orch:dg:all:/.test(x)), 'nothing to accept in a batch');
  clock += 5 * 3_600_000;
  assert.equal(await digest.tick(), null, 'no reminder spam for a side card');
});
