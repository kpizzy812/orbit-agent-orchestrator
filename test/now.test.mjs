process.env.ORBIT_LANG = 'en';
import test from 'node:test';
import assert from 'node:assert/strict';
import { accountLines, shiftNote, waitingTasks } from '../src/bot/now.mjs';
import { createInbox } from '../src/bot/inbox.mjs';

const now = Date.UTC(2030, 0, 1, 10, 0), H = 3_600_000;
const sample = () => ({ now, maxHeavy: 2, visible: key => key !== 'secret', accountOf: (agent, sub) => sub,
  orchestra: { watch: { w1: { heavy: true, at: now }, w2: { heavy: true, at: now, queued: true } },
    heavyQueue: [{ id: 'w2', dest: { project: 'shop', agent: 'claude' }, text: 'Browser tests' }, { id: 'w3', dest: { project: 'secret', agent: 'claude' }, text: 'Hidden' }],
    usageDefer: { entries: { d: { status: 'waiting', wakeAt: now + H, dest: { project: 'docs', agent: 'claude' }, text: 'Weekly report' } } },
    approvals: [{ status: 'queued', project: 'shop', agent: 'codex', summary: 'Deploy the shop' }, { status: 'pending', project: 'shop', summary: 'Not here' }] },
  limits: [{ jobKey: 'k1', agentId: 'claude', sub: 'second', projectKey: 'docs', title: 'Write the guide', until: now + 2 * H, convId: 'c1' }],
  queues: new Map([['k1', [{ jobKey: 'k1', projectKey: 'docs', prompt: 'behind a limit' }]], ['k2', [{ id: 7, jobKey: 'k2', projectKey: 'shop', agentId: 'claude', displayTitle: '↪ Check the coupons' }]]]),
  disk: [{ project: 'shop', agent: 'claude', title: 'New page', reason: 'Only 2 GB are free.' }] });

test('every waiting task has one plain reason and a time when it is known', () => {
  const list = waitingTasks(sample());
  assert.deepEqual(list.map(x => [x.kind, x.title]), [['disk', 'New page'], ['limit', 'Write the guide'], ['heavy', 'Browser tests'], ['window', 'Weekly report'], ['folder', 'Deploy the shop'], ['turn', 'Check the coupons']]);
  const why = Object.fromEntries(list.map(x => [x.kind, x.reason]));
  assert.equal(why.limit, 'The limit of account second is used up until 12:00');
  assert.equal(why.heavy, 'Heavy tasks run 2 at a time, 1 now. Place in line: 1');
  assert.match(why.window, /11:00/);
  assert.equal(why.disk, 'Only 2 GB are free.');
  assert.equal(list.some(x => x.title === 'Hidden'), false, 'a project that is not visible is not named');
});

test('accounts: used share, a limit with its end, a disabled one is left out, a stale reading is not a fact', () => {
  const readings = { a: { fiveHour: { used: 0.42, resetsAt: now + H } }, b: { fiveHour: { used: 1, resetsAt: now + H } }, c: { fiveHour: { used: 0.9, resetsAt: now - H } } };
  const lines = accountLines({ now, usageFor: id => readings[id], accounts: [{ id: 'a' }, { id: 'b', exhaustedUntil: now + H }, { id: 'c' }, { id: 'd', disabled: true }] });
  assert.deepEqual(lines.map(x => [x.id, x.state]), [['a', '42% used'], ['b', 'limit until 11:00'], ['c', 'free']]);
});

test('the Telegram screen names the account of running work and the reason of waiting work', () => {
  const box = createInbox({ state: {}, owner: 1, now: () => now, jobs: () => [{ jobKey: 'k', projectKey: 'shop', agentId: 'claude', chatId: 1, startedAt: now, title: 'Cart', account: 'second' }],
    waiting: () => waitingTasks(sample()).filter(x => x.kind === 'heavy') });
  const { text } = box.render(1);
  assert.match(text, /claude \(second\)/);
  assert.match(text, /In the queue: 1[\s\S]*shop[\s\S]*Browser tests[\s\S]*Place in line: 1/);
  assert.doesNotMatch(box.render(-100).text, /Browser tests/, 'a group does not see the queue of others');
});

test('a night shift that waits for both accounts is said on "Now", which otherwise would look idle', () => {
  const view = { active: true, until: now + 8 * H, working: 0, hold: { reason: 'limits', until: now + 2 * H } };
  const note = shiftNote(view, 'UTC');
  assert.equal(note, '🌙 Night shift until 18:00. Sessions working: 0. Nothing new is started right now: all allowed accounts are at their limit, until 12:00');
  assert.equal(shiftNote({ active: false }, 'UTC'), '');
  assert.equal(shiftNote({ active: true, until: now + H, working: 2 }, 'UTC'), '🌙 Night shift until 11:00. Sessions working: 2');
  const inbox = createInbox({ state: {}, owner: 1, shift: () => note });
  assert.match(inbox.render(1).text, /Night shift until 18:00/);
  assert.doesNotMatch(inbox.render(-1001).text, /Night shift/, 'a group is not told about the owner\u2019s night');
});
