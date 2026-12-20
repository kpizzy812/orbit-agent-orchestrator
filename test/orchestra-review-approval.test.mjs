import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApprovals } from '../src/orchestra/orchestra-approvals.mjs';
import { connectOrchestra } from '../src/orchestra/orchestra-bot.mjs';
import { approvalProvider, createChatActions } from '../src/miniapp/chat-actions.mjs';

process.env.ORBIT_LANG = 'en';

const owner = 42;
const ready = (id = 'item-1') => ({ id, runId:`run-${id}`, project:'demo', branch:`orbit/${id}`, commit:'a'.repeat(40) });
function fixture(extra = {}) {
  const s = { generation:'g1', chatId:owner, threadId:0, approvals:[], voiceCodes:true };
  let at = 10 ** 6;
  const deps = {
    s, owner, enabled:() => true, save() {}, now:() => at, notify:async () => ({ message_id:7 }),
    reviewBatch:async () => {}, dispatch:() => assert.fail('review must not dispatch'),
    resolve:() => assert.fail('review must not resolve a task'), posts:{ publish:() => assert.fail('review must not publish') },
    deliverChallenge:() => assert.fail('review must not deliver a voice code'), projects:() => ['demo'], log() {}, ...extra,
  };
  const approvals = createApprovals(deps);
  const decide = (id, approve) => approvals.decide(id, approve, owner, 'miniapp');
  const actions = createChatActions({ providers:[approvalProvider({ approvals, decide })] });
  return { s:deps.s, deps, approvals, actions, advance:ms => { at += ms; } };
}

test('validates, snapshots and deduplicates manifests before notification finishes', async () => {
  const { approvals, s } = fixture({ notify:() => delivery });
  const { promise:delivery, resolve } = Promise.withResolvers();
  const a = ready();
  const b = ready('item-2');
  for (const invalid of [[], Array(6).fill(a), [null], [{ ...a, commit:7 }], [{ ...a, branch:'bad\nbranch' }],
    [{ ...a, branch:'a'.repeat(256) }], [a, { ...a, branch:'conflicting' }]]) {
    await assert.rejects(approvals.requestBatch(invalid), /one to five/);
  }
  const input = [{ ...a, ignored:'not part of the approval' }, b, { ...a }];
  const waiting = approvals.requestBatch(input);
  input[0].branch = 'updated';
  input.pop();
  const same = await approvals.requestBatch([b, a]);
  assert.equal(s.approvals.length, 1);
  assert.deepEqual(s.approvals[0].items, [a, b]);
  assert.throws(() => { s.approvals[0].items = [ready('other')]; }, TypeError);
  assert.equal(approvals.holder({ project:a.project }), null);
  await assert.rejects(approvals.requestBatch([ready('other')]), /already open/);
  resolve({ message_id:7 });
  assert.deepEqual(await waiting, same);
});

for (const approve of [false, true]) {
  test(`simultaneous ${approve ? 'approval' : 'rejection'} and other taps record one decision`, async () => {
    const { promise:work, resolve } = Promise.withResolvers();
    const calls = [];
    const { approvals, actions } = fixture({ reviewBatch:async (items, decision) => {
      calls.push({ items, decision });
      await work;
    } });
    const manifest = [ready(), ready('item-2')];
    const request = await approvals.requestBatch(manifest);
    const [card] = actions.cards().cards;
    assert.equal(card.kind, 'review_batch');
    assert.deepEqual(card.items, manifest);
    assert.match(card.summary, /No push, merge, or deployment/);
    for (const item of manifest) for (const value of Object.values(item)) assert.ok(card.detail.includes(value));
    assert.deepEqual(card.buttons.map(b => b.id), ['yes', 'no']);
    const body = { card:card.id, revision:card.revision, button:approve ? 'yes' : 'no' };
    const decision = actions.run(body);
    const duplicate = await approvals.decide(request.id, !approve, owner);
    assert.equal(duplicate.changed, false);
    assert.equal(duplicate.record.status, 'reviewing');
    await assert.rejects(actions.run(body), { status:400 });
    assert.equal((await approvals.requestBatch(manifest)).id, request.id);
    assert.deepEqual(calls, [{ items:manifest, decision:approve }]);
    assert.ok(Object.isFrozen(calls[0].items));
    assert.ok(calls[0].items.every(Object.isFrozen));
    resolve();
    const { card:updated } = await decision;
    assert.equal(updated.status, approve ? 'approved' : 'rejected');
    assert.deepEqual(updated.buttons, []);
    assert.equal((await approvals.requestBatch(manifest)).id, request.id);
    assert.notEqual((await approvals.requestBatch([ready('next')])).id, request.id);
  });
}

test('stale reviews fail safely and are never queued or replayed', async () => {
  const { approvals, actions } = fixture({ reviewBatch:async () => {
    throw Object.assign(new Error('Branch changed\n token=do-not-show'), { code:'WORKSPACE_BUSY' });
  } });
  await approvals.requestBatch([ready()]);
  const [card] = actions.cards().cards;
  const { card:failed } = await actions.run({ card:card.id, button:'yes', revision:card.revision });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.title, 'Review not recorded');
  assert.match(failed.error, /Branch changed.*\[hidden\]/);
  assert.doesNotMatch(failed.error, /do-not-show|\n/);
  assert.deepEqual(failed.buttons, []);
  await approvals.drain();
  assert.equal(approvals.list()[0].status, 'failed');
});

test('owner, generation, expiry and no voice code apply after reload', async () => {
  const f = fixture();
  const request = await f.approvals.requestBatch([ready()]);
  const s = JSON.parse(JSON.stringify(f.s));
  const loaded = fixture({ s, reviewBatch:() => assert.fail('invalid decision must not run') });
  assert.ok(Object.isFrozen(loaded.approvals.pending()[0].items[0]));
  assert.equal(request.voicePrompted, undefined);
  assert.equal((await loaded.approvals.decide(request.id, true, owner, 'voice')).changed, false);
  await assert.rejects(loaded.approvals.decide(request.id, false, owner + 1), /Owner only/);
  loaded.advance(86400000);
  assert.equal((await loaded.approvals.decide(request.id, true, owner)).record.status, 'expired');
  const reoffered = await loaded.approvals.requestBatch([ready()]);
  assert.notEqual(reoffered.id, request.id);
  s.generation = 'g2';
  assert.deepEqual(await loaded.approvals.decide(reoffered.id, false, owner), { record:undefined, changed:false });
  assert.equal(s.approvals.at(-1).status, 'cancelled');
});

test('an interrupted review claim fails closed after restart', async () => {
  const f = fixture();
  const request = await f.approvals.requestBatch([ready()]);
  const s = JSON.parse(JSON.stringify(f.s));
  s.approvals[0].status = 'reviewing';
  const loaded = fixture({ s, reviewBatch:() => assert.fail('interrupted decision must not retry') });
  const result = await loaded.approvals.decide(request.id, true, owner);
  assert.equal(result.changed, false);
  assert.equal(result.record.status, 'failed');
  assert.match(result.record.error, /interrupted/);
});

test('Telegram shows the exact HTML-escaped manifest and no voice notice for a review', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-review-'));
  const state = { onboarding:{ step:'done' }, contexts:{}, jobs:{}, history:{} };
  const sent = [];
  const bus = connectOrchestra({ state, dir, owner, save() {}, getCtx:() => ({ chatId:owner, threadId:0 }),
    registry:{ list:() => [{ id:'agy', resolvedBin:'/fake' }] }, listProjects:() => ['demo'],
    notifyVoice:() => assert.fail('reviews should not send voice notices'),
    tgSend:async (...args) => { sent.push(args); return { message_id:7 }; },
  });
  t.after(() => { bus.close(); rmSync(dir, { recursive:true, force:true }); });
  bus.configure({ chatId:owner, threadId:0, agent:'agy' });
  const review = await bus.approvals.requestBatch([{ ...ready(), branch:'orbit/<demo>&review' }]);
  assert.equal(sent.length, 1);
  const [chatId, threadId, text, { parse_mode, reply_markup }] = sent[0];
  assert.deepEqual([chatId, threadId, parse_mode], [owner, 0, 'HTML']);
  assert.match(text, /No push, merge, or deployment/);
  assert.match(text, /<code>orbit\/&lt;demo&gt;&amp;review<\/code>/);
  assert.ok(text.includes(ready().commit));
  assert.equal(reply_markup.inline_keyboard[0][0].callback_data, `orch:yes:${review.id}`);
});
