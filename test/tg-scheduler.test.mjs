process.env.ORBIT_LANG = 'en';
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { createScheduler } from '../src/bot/tg-scheduler.mjs';

const GROUP = -1001234567890;
const pump = async (ms, step = 50) => { for (let i = 0; i < ms / step; i++) { mock.timers.tick(step); for (let j = 0; j < 6; j++) await Promise.resolve(); } };

// Fake Telegram: 429 when the group gets more than 20 calls in a rolling minute or two calls within 1 s.
function fakeNetwork() {
  const times = []; const net = { sent: [], limited: 0, draft: null };
  net.call = (label) => async () => {
    const t = Date.now();
    const recent = times.filter((x) => t - x < 60_000);
    const bad = recent.length >= 20 || (times.length && t - times[times.length - 1] < 900);
    if (bad) { net.limited++; return { ok: false, error_code: 429, parameters: { retry_after: 5 } }; }
    times.push(t); net.sent.push({ t, label });
    return { ok: true, result: label };
  };
  net.maxPerMinute = () => Math.max(0, ...net.sent.map((s) => net.sent.filter((x) => x.t >= s.t && x.t < s.t + 60_000).length));
  return net;
}

// 8 sessions: typing every 4.5 s, status edit every `editMs` (before: 2 s), plus one channel draft at 30 s.
async function simulate({ scheduled, editMs, minutes = 2 }) {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
  const net = fakeNetwork(); const logs = [];
  const sch = createScheduler({ log: (e) => logs.push(e) });
  const go = (method, body, opts, label) => {
    const exec = net.call(label);
    return scheduled ? sch.run(method, body, opts, exec) : exec();
  };
  let draftResult;
  const total = minutes * 60_000;
  for (let ms = 0; ms < total; ms += 500) {
    for (let s = 1; s <= 8; s++) {
      if (ms % 4500 === 0) go('sendChatAction', { chat_id: GROUP, message_thread_id: s }, { priority: 'typing' }, 'typing');
      const interval = scheduled ? sch.statusIntervalMs(GROUP) : editMs;
      if (ms % Math.max(500, Math.round(interval / 500) * 500) === (s * 500) % Math.max(500, Math.round(interval / 500) * 500)) go('editMessageText', { chat_id: GROUP, message_id: s }, { priority: 'status', key: `st:${s}` }, 'status');
    }
    if (ms === 30_000) draftResult = go('sendRichMessage', { chat_id: GROUP, message_thread_id: 99 }, { priority: 'high' }, 'draft');
    await pump(500);
  }
  await pump(30_000);
  const draft = await Promise.race([draftResult, Promise.resolve('pending')]);
  const out = { net, draft, logs, sch };
  mock.timers.reset();
  return out;
}

test('simulation before/after: 8 sessions + channel draft', async () => {
  const before = await simulate({ scheduled: false, editMs: 2000 });
  const after = await simulate({ scheduled: true });
  const perMin = (r, min) => Math.round(r.net.sent.length / min);
  console.log(`before: ${Math.round((before.net.sent.length + before.net.limited) / 2.5)} calls/min attempted, ${before.net.limited} got 429`);
  console.log(`after: ${after.net.sent.length} sent, ${after.net.limited} 429, max/min ${after.net.maxPerMinute()}, ~${perMin(after, 2.5)}/min`);
  assert.ok(before.net.limited > 100);
  assert.equal(after.net.limited, 0);
  assert.ok(after.net.maxPerMinute() <= 20);
  assert.equal(after.draft.ok, true);
  assert.ok(after.net.sent.some((s) => s.label === 'draft'));
  assert.ok(after.logs.some((e) => e.event === 'tg.rate' && e.coalesced + e.delayed + e.dropped > 0));
});

test('429 for a chat blocks it, high priority waits, typing is dropped', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
  const sch = createScheduler();
  sch.limited(GROUP, 5);
  const calls = [];
  const typing = await sch.run('sendChatAction', { chat_id: GROUP }, { priority: 'typing' }, async () => { calls.push('t'); return { ok: true }; });
  assert.equal(typing.ok, true); assert.deepEqual(calls, []);
  const high = sch.run('sendMessage', { chat_id: GROUP }, { priority: 'high' }, async () => { calls.push('h'); return { ok: true }; });
  await pump(1000); assert.deepEqual(calls, []);
  await pump(5000); await high; assert.deepEqual(calls, ['h']);
  mock.timers.reset();
});

test('status interval grows with the number of live sessions', () => {
  const sch = createScheduler();
  const base = sch.statusIntervalMs(GROUP);
  for (let i = 0; i < 8; i++) sch.run('editMessageText', { chat_id: GROUP, message_id: i }, { priority: 'status', key: `k${i}` }, async () => ({ ok: true }));
  assert.ok(base >= 10_000);
  assert.ok(sch.statusIntervalMs(GROUP) > base);
});
