// One morning message (integration of track C's autonomy digest and track D's approvals list):
// the approvals ride on the autonomy digest as a section, D does not send a second morning list,
// and one "accept all ready" covers the ready branches and the approvals.
process.env.ORBIT_LANG = 'en';
process.env.ORBIT_TZ = 'UTC';
process.env.ORBIT_DIGEST_HOUR = '9';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApprovals } from '../src/orchestra/orchestra-approvals.mjs';
import { createApprovalDigest, recordHash } from '../src/orchestra/approval-digest.mjs';
import { connectOrchestra } from '../src/orchestra/orchestra-bot.mjs';

const OWNER = 12_345_678;
const HOUR = 3_600_000;
const ready = (id = 'item-1') => ({ id, runId: `run-${id}`, project: 'app', branch: `orbit/${id}`, commit: 'a'.repeat(40) });
const callbacks = markup => (markup?.inline_keyboard || []).flat().map(b => b.callback_data);

function unit({ start = Date.UTC(2026, 11, 23, 6, 0), pending = () => false, extra = undefined } = {}) {
  let clock = start;
  const s = { generation: 1, chatId: OWNER, threadId: 0 };
  const sent = [], edits = [], hosts = [], reviews = [];
  const approvals = createApprovals({ s, owner: OWNER, posts: { publish: async () => ({ message_id: 9 }) }, enabled: () => true, save: () => {}, now: () => clock,
    notify: async () => ({ message_id: 100 }), updateCard: async () => {}, reviewBatch: async (items, approve) => { reviews.push({ items, approve }); },
    resolve: () => { throw new Error('no sessions'); }, dispatch: async () => ({}),
    projects: () => ['app'], getProjectDir: () => null, agents: () => ['claude'], log: () => {} });
  const digest = createApprovalDigest({ s, owner: OWNER, approvals, now: () => clock, save: () => {}, tz: 'UTC', hour: 9, morningPending: pending,
    send: async (chatId, threadId, text, opts) => { sent.push({ text, opts }); return { message_id: 500 + sent.length }; }, ...(extra ? { extra } : {}),
    edit: async (chatId, id, card) => edits.push({ id, card }), updateCard: async () => {}, hostCard: async id => { hosts.push(id); } });
  return { s, approvals, digest, sent, edits, hosts, reviews, ask: (text, summary) => approvals.request({ project: 'app', agent: 'claude', id: null }, text, summary),
    set: ms => { clock = ms; } };
}

test('a section on a plain morning message claims the morning; decisions redraw it with the rest of the message', async () => {
  const h = unit();
  assert.equal(h.digest.openSection(), null, 'nothing waiting: no section');
  await h.ask('deploy to prod', 'Deploy app to prod');
  const section = h.digest.openSection();
  assert.match(section.text, /Waiting for you: 1/);
  assert.match(section.text, /One by one: \/orchestrator approvals/);
  assert.deepEqual(callbacks({ inline_keyboard: section.buttons }), [`orch:dg:all:${section.id}`]);
  await h.digest.bindSection(section.id, { chatId: OWNER, threadId: 0, messageId: 77, head: 'NIGHT SUMMARY', headButtons: [[{ text: 'Pause', callback_data: 'orch:np' }]] });
  // The morning list of its own does not go out today; nothing else is sent either.
  h.set(Date.UTC(2026, 11, 23, 9, 30));
  assert.equal(await h.digest.tick(), null);
  assert.equal(h.sent.length, 0);
  const result = await h.digest.decideAll(section.id, OWNER, 'telegram');
  assert.equal(result.hosted, true);
  const last = h.edits.at(-1);
  assert.equal(last.id, 77);
  assert.match(last.card.text, /^NIGHT SUMMARY\n\n.*Accepted in one tap/s);
  assert.deepEqual(callbacks(last.card.reply_markup), ['orch:np']);
  // The next day the morning list is due again.
  h.set(Date.UTC(2026, 11, 24, 9, 30));
  await h.ask('merge the PR', 'Merge the PR into main');
  assert.ok(await h.digest.tick());
  assert.equal(h.sent.length, 1);
});

test('the own morning list waits while the autonomy morning is pending, then goes out if nobody claimed it', async () => {
  let pending = true;
  const h = unit({ start: Date.UTC(2026, 11, 23, 9, 5), pending: () => pending });
  await h.ask('deploy to prod', 'Deploy app to prod');
  assert.equal(await h.digest.tick(), null);
  assert.equal(h.sent.length, 0);
  pending = false; // the night digest was silent (nothing to accept): the list goes out on its own
  assert.ok(await h.digest.tick());
  assert.equal(h.sent.length, 1);
});

test('a section on a review card: one "accept all" also accepts the ready branches; a newer list retires it in place', async () => {
  const h = unit();
  await h.ask('deploy to prod', 'Deploy app to prod');
  const section = h.digest.openSection();
  const review = await h.approvals.requestBatch([ready(), ready('item-2')], { digest: { key: '2026-12-22', section: section.id } });
  await h.digest.bindSection(section.id, { recordId: review.id });
  const view = h.digest.sectionView(section.id, { extraReady: 2 });
  assert.match(view.buttons[0][0].text, /Accept all ready \(3\)/);
  // A per-row decision changes rows, not the reviewed content: the batch still accepts the rest.
  const before = recordHash(h.approvals.get(review.id));
  await h.approvals.decideRow(review.id, 0, false, OWNER);
  assert.equal(recordHash(h.approvals.get(review.id)), before);
  await h.digest.decideAll(section.id, OWNER, 'telegram');
  assert.deepEqual(h.reviews.map(r => [r.items.map(x => x.id), r.approve]), [[['item-1'], false], [['item-2'], true]]);
  assert.ok(h.hosts.includes(review.id), 'the hosting review card was redrawn');
  assert.equal(h.edits.length, 0, 'never edits the review card around the bot');
  assert.equal(h.digest.sectionView(section.id).open, false);
  // A manual list later: an open hosted section is marked outdated through its host.
  const h2 = unit();
  await h2.ask('deploy to prod', 'Deploy app to prod');
  const open = h2.digest.openSection();
  await h2.digest.bindSection(open.id, { recordId: (await h2.approvals.requestBatch([ready()], { digest: { section: open.id } })).id });
  await h2.digest.sendDigest('manual');
  assert.match(h2.digest.sectionView(open.id).text, /outdated/);
  assert.equal(h2.hosts.length, 1);
});

test('bot: the night digest and the waiting approvals arrive as one morning message with one accept-all', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-morning-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let clock = Date.UTC(2026, 11, 22, 20, 0);
  const state = { onboarding: { step: 'done' }, contexts: {}, jobs: {}, history: {} };
  const dm = { chatId: OWNER, threadId: 0, projectKey: '_root', agentId: 'a', convId: 'main' };
  const messages = [], edits = [];
  const api = connectOrchestra({ state, dir, owner: OWNER, save() {}, now: () => clock, getCtx: () => dm,
    getJobKey: c => `topic:${c.chatId}:${c.threadId}`, getProjectDir: p => `/projects/${p}`,
    registry: { list: () => [{ id: 'a', resolvedBin: true }] }, trusted: false, listProjects: () => ['app'], activeJobs: new Map(),
    enqueueTask: () => ({ queued: false }), stopJob: () => true, createProjectTopic: async () => assert.fail('no topics'), topicDeepLink: () => '', log: () => {},
    tgSend: async (chatId, threadId, text, extra) => { messages.push({ text, ...extra }); return { message_id: 700 + messages.length }; },
    editApproval: async (chatId, id, view) => { edits.push({ id, view }); }, stripApproval: async () => {} });
  t.after(() => api.close());
  await api.command(dm, '/orchestrator', 'on', false);
  api.autonomy.toggle(true);
  api.autonomy.setSchedule('night');
  assert.equal(api.autonomy.morningPending(), false, 'outside the window, last night needs no digest yet');
  clock = Date.UTC(2026, 11, 23, 2, 0);
  assert.equal(api.autonomy.morningPending(), true);
  // Overnight: a proposal from a report, and an approval request waiting for the owner.
  api.autonomy.intakeReport('app', 'ORBIT_FOLLOWUP {"title":"Parallelize the slow integration tests","kind":"next"}', 'task:1');
  await api.approvals.request({ project: 'app', agent: 'a', id: null }, 'deploy app to prod', 'Deploy app to prod');
  const cards = messages.length;
  clock = Date.UTC(2026, 11, 23, 8, 30); // the night window (23:00-08:00) is over
  await api.tick([]);
  clock = Date.UTC(2026, 11, 23, 9, 30); // the approvals list hour
  await api.tick([]);
  clock = Date.UTC(2026, 11, 23, 10, 30);
  await api.tick([]);
  const morning = messages.slice(cards);
  assert.equal(morning.length, 1, 'one morning message');
  assert.match(morning[0].text, /Night 2026-12-22/);
  assert.match(morning[0].text, /Waiting for you: 1/);
  assert.doesNotMatch(morning[0].text, /Approvals waiting: \d/, 'the approvals are listed once');
  const buttons = callbacks(morning[0].reply_markup);
  assert.equal(buttons.filter(b => b.startsWith('orch:dg:all:')).length, 1);
  assert.ok(buttons.includes('orch:np'));
  const toasts = [];
  const done = await api.callback(dm, buttons.find(b => b.startsWith('orch:dg:all:')), () => assert.fail('the morning message is redrawn in place'), OWNER, 700 + cards + 1, text => toasts.push(text));
  assert.equal(done, true);
  const redraw = edits.find(e => e.id === 700 + cards + 1);
  assert.ok(redraw, 'the morning message was edited');
  assert.match(redraw.view.text, /Night 2026-12-22/);
  assert.match(redraw.view.text, /Accepted in one tap/);
});

test('bot: a review card hosting the approvals renders one accept-all for both', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-morning-card-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const state = { onboarding: { step: 'done' }, contexts: {}, jobs: {}, history: {} };
  const dm = { chatId: OWNER, threadId: 0, projectKey: '_root', agentId: 'a', convId: 'main' };
  const messages = [];
  const api = connectOrchestra({ state, dir, owner: OWNER, save() {}, now: () => Date.UTC(2026, 11, 23, 8, 30), getCtx: () => dm,
    getJobKey: c => `topic:${c.chatId}:${c.threadId}`, getProjectDir: p => `/projects/${p}`,
    registry: { list: () => [{ id: 'a', resolvedBin: true }] }, trusted: false, listProjects: () => ['app'], activeJobs: new Map(),
    enqueueTask: () => ({ queued: false }), stopJob: () => true, createProjectTopic: async () => assert.fail('no topics'), topicDeepLink: () => '', log: () => {},
    tgSend: async (chatId, threadId, text, extra) => { messages.push({ text, ...extra }); return { message_id: 800 + messages.length }; },
    editApproval: async () => {}, stripApproval: async () => {} });
  t.after(() => api.close());
  await api.command(dm, '/orchestrator', 'on', false);
  await api.approvals.request({ project: 'app', agent: 'a', id: null }, 'deploy app to prod', 'Deploy app to prod');
  const section = api.digest.openSection();
  const night = { key: '2026-12-22', runs: 1, done: [], ready: [{ project: 'app', title: 'Faster tests', stat: '1 file changed' }], owner: [], blocked: [], held: 0, waiting: 0, proposals: 0, usage: '', counts: { done: 0, owner: 0, blocked: 0 }, section: section.id };
  const review = await api.approvals.requestBatch([ready()], { digest: night });
  await api.digest.bindSection(section.id, { recordId: review.id });
  const card = messages.at(-1);
  assert.match(card.text, /Ready to accept/);
  assert.match(card.text, /Waiting for you: 1/);
  const buttons = callbacks(card.reply_markup);
  assert.deepEqual(buttons.filter(b => /^orch:(?:yes|dg:all):/.test(b)), [`orch:dg:all:${section.id}`], 'one accept-all, from the combined list');
  assert.ok(buttons.includes(`orch:no:${review.id}`));
  assert.ok(Buffer.byteLength(card.text) < 4096);
});

test('side cards (the weekly payout) ride on the section with their own button, never under accept-all', async () => {
  const pay = [{ text: 'Pay', callback_data: 'orch:tk:pay:abcdef12' }];
  const h = unit({ extra: () => ({ lines: ['Weekly bug payout: 2 reports'], rows: [pay], count: 1 }) });
  const section = h.digest.openSection();
  assert.ok(section, 'a payout alone is worth a section');
  assert.match(section.text, /Waiting for you: 1/);
  assert.match(section.text, /Weekly bug payout/);
  assert.deepEqual(callbacks({ inline_keyboard: section.buttons }), ['orch:tk:pay:abcdef12']);
  await h.ask('deploy to prod', 'Deploy app to prod');
  const both = h.digest.openSection();
  assert.deepEqual(callbacks({ inline_keyboard: both.buttons }), [`orch:dg:all:${both.id}`, 'orch:tk:pay:abcdef12']);
});
