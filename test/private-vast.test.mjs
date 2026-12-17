import test from 'node:test';
import assert from 'node:assert/strict';
import { createVastIdle, idleMinutes, DEFAULT_IDLE_MINUTES } from '../src/private/vast-idle.mjs';
import { vastAgentEnv, vastEndpoint, DEFAULT_ENDPOINT } from '../src/vast/vast-session.mjs';
import { vastDownNotice } from '../src/private/private-ui.mjs';

function idle({ minutes = 20, session, activity = 0, busy = false, now = { value: 1_000_000 } } = {}) {
  const calls = { stop: 0, notices: [] };
  const sessionRef = { value: session };
  const watcher = createVastIdle({
    minutes, read: () => sessionRef.value, activityAt: () => activity, busy: () => busy,
    stop: async () => { calls.stop++; sessionRef.value = null; },
    notify: async (...args) => { calls.notices.push(args); }, now: () => now.value,
  });
  return { watcher, calls, now, sessionRef };
}
const ready = (extra = {}) => ({ phase: 'ready', chatId: 5, threadId: 9, readyAt: 1_000_000, ...extra });

test('idle minutes parse: default, zero turns it off, junk falls back', () => {
  assert.equal(idleMinutes(undefined), DEFAULT_IDLE_MINUTES);
  assert.equal(idleMinutes(''), DEFAULT_IDLE_MINUTES);
  assert.equal(idleMinutes('15'), 15);
  assert.equal(idleMinutes('0'), 0);
  for (const bad of ['-3', '2.5', 'abc', '99999']) assert.equal(idleMinutes(bad), DEFAULT_IDLE_MINUTES, bad);
});

test('the GPU is stopped after N idle minutes and the owner is told where it matters', async () => {
  const { watcher, calls, now } = idle({ session: ready() });
  now.value += 19 * 60_000;
  assert.equal(await watcher.check(), false);
  assert.equal(calls.stop, 0);
  now.value += 2 * 60_000;
  assert.equal(await watcher.check(), true);
  assert.equal(calls.stop, 1);
  assert.deepEqual(calls.notices[0].slice(0, 2), [5, 9]);
  assert.match(calls.notices[0][2], /stopped after 20 min/);
});

test('work resets the clock and a running job is never stopped', async () => {
  const worked = idle({ session: ready(), activity: 1_000_000 + 15 * 60_000 });
  worked.now.value += 30 * 60_000;
  assert.equal(await worked.watcher.check(), false, 'last work 15 min ago');
  worked.now.value += 6 * 60_000;
  assert.equal(await worked.watcher.check(), true);
  const busy = idle({ session: ready(), busy: true });
  busy.now.value += 5 * 3600_000;
  assert.equal(await busy.watcher.check(), false);
  assert.equal(busy.calls.stop, 0);
});

test('auto-stop only applies to a ready session and can be turned off', async () => {
  for (const session of [null, { phase: 'starting', startedAt: 1_000_000 }, { phase: 'failed' }]) {
    const { watcher, calls, now } = idle({ session });
    now.value += 10 * 3600_000;
    assert.equal(await watcher.check(), false);
    assert.equal(calls.stop, 0);
  }
  const off = idle({ minutes: 0, session: ready() });
  off.now.value += 10 * 3600_000;
  assert.equal(await off.watcher.check(), false);
  assert.equal(off.watcher.remaining(), null);
});

test('a failed stop is reported to the log, not thrown, and can be retried', async () => {
  const logs = [];
  const now = { value: 1_000_000 };
  let fail = true;
  const watcher = createVastIdle({
    minutes: 5, read: () => ready(), activityAt: () => 0, busy: () => false,
    stop: async () => { if (fail) throw new Error('systemctl failed'); }, notify: async () => {}, now: () => now.value, log: entry => logs.push(entry),
  });
  now.value += 6 * 60_000;
  assert.equal(await watcher.check(), false);
  assert.equal(logs[0].event, 'vast.idle_stop_failed');
  fail = false;
  assert.equal(await watcher.check(), true);
});

test('remaining minutes count down to the stop', () => {
  const { watcher, now } = idle({ minutes: 20, session: ready() });
  assert.equal(watcher.remaining(), 20);
  now.value += 12 * 60_000;
  assert.equal(watcher.remaining(), 8);
  now.value += 60 * 60_000;
  assert.equal(watcher.remaining(), 0);
});

test('the timer starts once and closes cleanly', () => {
  const timers = [];
  const watcher = createVastIdle({ minutes: 5, read: () => null, activityAt: () => 0, busy: () => false, stop: async () => {}, notify: async () => {},
    setTimer: (fn, ms) => { const t = { fn, ms, unref() {} }; timers.push(t); return t; }, clearTimer: t => { t.cleared = true; } });
  watcher.start(); watcher.start();
  assert.equal(timers.length, 1);
  watcher.close();
  assert.equal(timers[0].cleared, true);
});

test('the endpoint of the local gateway comes from the environment but must stay loopback', () => {
  assert.equal(vastEndpoint(''), DEFAULT_ENDPOINT);
  assert.equal(vastEndpoint(undefined), DEFAULT_ENDPOINT);
  assert.equal(vastEndpoint('http://127.0.0.1:4100'), 'http://127.0.0.1:4100');
  assert.equal(vastEndpoint('http://localhost:4100/'), 'http://localhost:4100');
  for (const bad of ['https://gpu.example.org:4000', 'http://10.0.0.5:4000', 'http://user:pw@127.0.0.1:4000', 'http://127.0.0.1:4000/v1?x=1', 'nonsense', 'http://127.0.0.1.evil.test']) {
    assert.throws(() => vastEndpoint(bad), /VAST_ENDPOINT/, bad);
  }
});

test('the agent environment points at the endpoint and carries no rental or weights credentials', () => {
  const env = vastAgentEnv({ VAST_API_KEY: 'k', VAST_INSTANCE: '1', HF_TOKEN: 'h', HUGGING_FACE_HUB_TOKEN: 'h2', ANTHROPIC_API_KEY: 'a', PATH: '/bin' }, 'http://127.0.0.1:4100');
  assert.equal(env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:4100');
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, 'local-vast-proxy');
  for (const key of ['VAST_API_KEY', 'VAST_INSTANCE', 'HF_TOKEN', 'HUGGING_FACE_HUB_TOKEN', 'ANTHROPIC_API_KEY']) assert.equal(env[key], undefined, key);
  assert.equal(env.PATH, '/bin');
  assert.equal(vastAgentEnv({}).ANTHROPIC_BASE_URL, DEFAULT_ENDPOINT);
});

test('the "Vast is off" message says what happened and what to do, for each state', () => {
  assert.match(vastDownNotice({ unit: null, session: null }), /off.*inactivity.*\/vast coder/s);
  assert.match(vastDownNotice({ unit: 'coder', session: { phase: 'starting' } }), /still starting/);
  assert.match(vastDownNotice({ unit: null, session: { phase: 'failed', error: 'budget exhausted' } }), /failed to start: budget exhausted/);
  for (const text of [vastDownNotice({ unit: null, session: null }), vastDownNotice({ unit: 'coder', session: { phase: 'starting' } })]) assert.match(text, /nothing was run/i);
});
