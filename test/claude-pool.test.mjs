import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applySubscription, createClaudePool, parseDisabled, parseReserve, parsePriority, parseSubscriptions, sessionFileExists } from '../src/agents/claude-pool.mjs';
import { configErrors } from '../src/config.mjs';

const T0 = Date.UTC(2026, 11, 16, 12, 0, 0);
const H = 3600000;
const subs = (...ids) => ids.map(id => ({ id, configDir: null, token: null }));
function make(ids, extra = {}) {
  const state = extra.state || {};
  let clock = T0;
  const saves = { n: 0 };
  const pool = createClaudePool({ subs: subs(...ids), getState: () => state, save: () => { saves.n++; }, now: () => clock, ...extra.opts });
  return { pool, state, saves, tick: ms => { clock += ms; } };
}

test('without configuration there is one ambient account and nothing changes', () => {
  const { subs: list, errors } = parseSubscriptions({ CLAUDE_CODE_OAUTH_TOKEN: 'secret-token' });
  assert.deepEqual(errors, []);
  assert.deepEqual(list, [{ id: 'default', configDir: null, token: null }]);
  const base = { PATH: '/bin', CLAUDE_CODE_OAUTH_TOKEN: 'secret-token', ANTHROPIC_API_KEY: 'k' };
  assert.deepEqual(applySubscription(base, list[0]), base, 'the ambient account keeps the environment as is');
  const { pool } = make(['default']);
  assert.equal(pool.multi, false);
  const lease = pool.acquire();
  assert.equal(lease.sub.id, 'default');
});

test('subscriptions are read from the list and per-id variables; bad entries are reported without values', () => {
  const { subs: list, errors } = parseSubscriptions({
    CLAUDE_SUBSCRIPTIONS: 'main, second-acc,Bad Id,main,third',
    CLAUDE_SUB_SECOND_ACC_CONFIG_DIR: '/srv/claude-two',
    CLAUDE_SUB_SECOND_ACC_OAUTH_TOKEN: 'tok-two',
    CLAUDE_SUB_THIRD_CONFIG_DIR: 'relative/dir',
  });
  assert.deepEqual(list.map(s => s.id), ['main', 'second-acc']);
  assert.deepEqual(list[1], { id: 'second-acc', configDir: '/srv/claude-two', token: 'tok-two' });
  assert.equal(errors.length, 3);
  assert.ok(errors.every(e => !e.includes('tok-two') && !e.includes('relative/dir')), 'no values in messages');
  assert.deepEqual(configErrors({ BOT_TOKEN: 'x', CLAUDE_SUBSCRIPTIONS: 'a b' }, { getExact: () => ({}) }).filter(e => e.startsWith('CLAUDE_')), ['CLAUDE_SUBSCRIPTIONS: invalid id']);
});

test('account environment replaces ambient credentials and never leaks them to another account', () => {
  const base = { PATH: '/bin', CLAUDE_CODE_OAUTH_TOKEN: 'ambient', ANTHROPIC_API_KEY: 'api', ANTHROPIC_AUTH_TOKEN: 'auth', CLAUDE_CONFIG_DIR: '/ambient' };
  const dirOnly = applySubscription(base, { id: 'b', configDir: '/srv/b', token: null });
  assert.equal(dirOnly.CLAUDE_CONFIG_DIR, '/srv/b');
  for (const key of ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']) assert.equal(dirOnly[key], undefined, key);
  const tokenOnly = applySubscription(base, { id: 'c', configDir: null, token: 'tok-c' });
  assert.equal(tokenOnly.CLAUDE_CODE_OAUTH_TOKEN, 'tok-c');
  assert.equal(tokenOnly.CLAUDE_CONFIG_DIR, undefined);
  assert.equal(tokenOnly.ANTHROPIC_API_KEY, undefined);
  assert.equal(base.CLAUDE_CODE_OAUTH_TOKEN, 'ambient', 'the input is not mutated');
});

test('new sessions go to the least loaded account, ties are round-robin', () => {
  const { pool } = make(['a', 'b', 'c']);
  const order = [];
  for (let i = 0; i < 3; i++) { const l = pool.acquire(); order.push(l.sub.id); l.release(); }
  assert.deepEqual(order, ['a', 'b', 'c'], 'idle accounts take turns');
  const held = [pool.acquire(), pool.acquire(), pool.acquire()];
  assert.deepEqual(held.map(l => l.sub.id).sort(), ['a', 'b', 'c'], 'three parallel sessions use three accounts');
  held[1].release();
  const next = pool.acquire();
  assert.equal(next.sub.id, held[1].sub.id, 'the account that freed up is the least loaded');
  const loads = Object.fromEntries(pool.snapshot().map(s => [s.id, s.active]));
  assert.deepEqual(Object.values(loads), [1, 1, 1]);
});

test('load is split evenly across many sessions', () => {
  const { pool } = make(['a', 'b']);
  const leases = Array.from({ length: 10 }, () => pool.acquire());
  assert.deepEqual(pool.snapshot().map(s => s.active), [5, 5]);
  for (const l of leases) l.release();
  assert.deepEqual(pool.snapshot().map(s => s.active), [0, 0]);
});

test('a session stays on its account for resume, also after a restart (state is JSON)', () => {
  const first = make(['a', 'b']);
  const l1 = first.pool.acquire();           // a
  l1.bind('conv-1');
  const l2 = first.pool.acquire();           // b
  l2.bind('conv-2');
  l1.release(); l2.release();
  const restarted = make(['a', 'b'], { state: JSON.parse(JSON.stringify(first.state)) });
  for (let i = 0; i < 4; i++) {
    const r1 = restarted.pool.acquire({ convId: 'conv-1' });
    const r2 = restarted.pool.acquire({ convId: 'conv-2' });
    assert.equal(r1.sub.id, 'a');
    assert.equal(r2.sub.id, 'b');
    assert.equal(r1.how, 'pinned');
    r1.release(); r2.release();
  }
  assert.equal(restarted.pool.pinnedTo('conv-1'), 'a');
});

test('resume stays on the pinned account even when it is busy or exhausted', () => {
  const { pool } = make(['a', 'b']);
  const l = pool.acquire(); l.bind('conv-x'); l.release(); // pinned to a
  pool.acquire(); pool.acquire(); pool.acquire();          // a is busy
  pool.markExhausted('a', T0 + 2 * H);
  const r = pool.acquire({ convId: 'conv-x' });
  assert.equal(r.sub.id, 'a');
  assert.equal(r.allExhausted, true, 'the caller can see the pinned account is limited');
});

test('legacy sessions without a pin are found by their session file', () => {
  const root = mkdtempSync(join(tmpdir(), 'pool-'));
  try {
    const home = join(root, 'home'), second = join(root, 'second');
    mkdirSync(join(home, '.claude', 'projects', 'p1'), { recursive: true });
    mkdirSync(join(second, 'projects', 'p2'), { recursive: true });
    writeFileSync(join(home, '.claude', 'projects', 'p1', 'old-1.jsonl'), '');
    writeFileSync(join(second, 'projects', 'p2', 'old-2.jsonl'), '');
    const state = {};
    const pool = createClaudePool({ subs: [{ id: 'default', configDir: null, token: null }, { id: 'second', configDir: second, token: null }], getState: () => state, homeDir: home });
    assert.equal(pool.acquire({ convId: 'old-1' }).sub.id, 'default');
    assert.equal(pool.acquire({ convId: 'old-2' }).sub.id, 'second');
    assert.equal(pool.pinnedTo('old-2'), 'second', 'found sessions are pinned from now on');
    assert.equal(sessionFileExists(second, '../old-2'), false, 'ids with path parts are rejected');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('an exhausted account is skipped until the reset, then returns', () => {
  const { pool, tick } = make(['a', 'b']);
  assert.equal(pool.markExhausted('a', T0 + 2 * H), T0 + 2 * H);
  for (let i = 0; i < 4; i++) { const l = pool.acquire(); assert.equal(l.sub.id, 'b'); assert.equal(l.allExhausted, false); l.release(); }
  assert.equal(pool.snapshot().find(s => s.id === 'a').exhaustedUntil, T0 + 2 * H);
  tick(2 * H + 1);
  const seen = new Set();
  for (let i = 0; i < 2; i++) { const l = pool.acquire(); seen.add(l.sub.id); l.release(); }
  assert.deepEqual([...seen].sort(), ['a', 'b']);
  assert.equal(pool.snapshot().find(s => s.id === 'a').exhaustedUntil, null);
});

test('without a reset time the cooldown applies; a success clears the mark', () => {
  const { pool, tick } = make(['a', 'b'], { opts: { cooldownMs: 10 * 60_000 } });
  assert.equal(pool.markExhausted('a', null), T0 + 10 * 60_000);
  assert.equal(pool.markExhausted('a', T0 - 5), T0 + 10 * 60_000, 'a reset time in the past falls back to the cooldown');
  assert.equal(pool.markExhausted('a', T0 + 30 * 24 * H), T0 + 10 * 60_000, 'an absurd reset time falls back to the cooldown');
  tick(11 * 60_000);
  assert.equal(pool.exhaustedUntil('a'), 0);
  pool.markExhausted('b', T0 + 20 * H);
  assert.equal(pool.clearExhausted('b'), true);
  assert.equal(pool.clearExhausted('b'), false);
  assert.equal(pool.markExhausted('nope', null), null);
});

test('when every account is exhausted the one that resets first is used and flagged', () => {
  const { pool } = make(['a', 'b']);
  pool.markExhausted('a', T0 + 5 * H);
  pool.markExhausted('b', T0 + 2 * H);
  const l = pool.acquire();
  assert.equal(l.sub.id, 'b');
  assert.equal(l.allExhausted, true);
});

test('exhaustion and pins survive JSON reload; damaged state is repaired', () => {
  const a = make(['a', 'b']);
  a.pool.markExhausted('a', T0 + 3 * H);
  const l = a.pool.acquire(); l.bind('c-1');
  const reloaded = make(['a', 'b'], { state: JSON.parse(JSON.stringify(a.state)) });
  assert.equal(reloaded.pool.exhaustedUntil('a'), T0 + 3 * H);
  assert.equal(reloaded.pool.pinnedTo('c-1'), 'b');
  const broken = make(['a', 'b'], { state: { claudePool: { pins: [], exhausted: 'x', cursor: -4 } } });
  assert.equal(broken.pool.acquire().sub.id, 'a');
});

test('a pin to a removed account is dropped and the session is re-balanced', () => {
  const { pool } = make(['a', 'b'], { state: { claudePool: { pins: { 'c-9': 'gone' }, exhausted: {}, cursor: 0 } } });
  const l = pool.acquire({ convId: 'c-9' });
  assert.ok(['a', 'b'].includes(l.sub.id));
  assert.equal(pool.pinnedTo('c-9'), l.sub.id);
});

test('the snapshot lists load and pinned sessions but never secrets', () => {
  const state = {};
  const pool = createClaudePool({ subs: [{ id: 'a', configDir: '/srv/a', token: 'tok-a' }, { id: 'b', configDir: null, token: null }], getState: () => state });
  const l = pool.acquire(); l.bind('c-1');
  const snap = pool.snapshot();
  assert.deepEqual(snap.map(s => [s.id, s.active, s.sessions]), [['a', 1, 1], ['b', 0, 0]]);
  assert.ok(!JSON.stringify(snap).includes('tok-a') && !JSON.stringify(snap).includes('/srv/a'));
  assert.ok(!JSON.stringify(state).includes('tok-a'), 'persisted state holds no secrets');
});

test('released leases are idempotent and the pin table is bounded', () => {
  const { pool, state } = make(['a']);
  const l = pool.acquire();
  l.release(); l.release();
  assert.equal(pool.snapshot()[0].active, 0);
  for (let i = 0; i < 2100; i++) pool.acquire().bind(`c-${i}`);
  assert.equal(Object.keys(state.claudePool.pins).length, 2000);
  assert.equal(state.claudePool.pins['c-0'], undefined);
  assert.equal(state.claudePool.pins['c-2099'], 'a');
});

test('the bot wires the pool into spawn, exit handling, status and env', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../src/bot/bot.mjs', import.meta.url), 'utf8');
  assert.match(src, /agent\.id === 'claude' \? claudePool\.acquire\(\{ convId, only: placement\?\.accounts \|\| seatOnly \|\| paceOnly, use: task\.reserve \}\)/, 'chosen per process, resumed by the session id');
  assert.match(src, /agentEnv\(\{[^\n]*\}, agent\.id, subLease\?\.sub\)/, 'the account environment reaches the spawn');
  assert.match(src, /subLease\.bind\(id\)|subLease\?\.bind\(id\)/, 'a new session id is pinned');
  assert.match(src, /claudePool\.markExhausted\(subLease\.sub\.id, limitHold\?\.until \?\? quota\.until\)/, 'a limit error marks the account');
  assert.match(src, /subLease\.release/, 'the account is released when the process ends');
  assert.match(src, /claudeSubscriptionLines\(ctx\)/, 'status shows the accounts');
  assert.match(src, /const claudeSubs = CLIENT \?/, 'client workers keep their own single login');
});

test('limitFor: read-only view of the account a session would use and its limit', () => {
  const { pool, state } = make(['a', 'b']);
  assert.deepEqual(pool.limitFor({ convId: null }), { subId: null, until: 0 });
  pool.acquire({ convId: 'c1' }).release(); // pins c1 to a (round robin)
  const cursor = state.claudePool.cursor;
  pool.markExhausted('a', T0 + 2 * H);
  assert.deepEqual(pool.limitFor({ convId: 'c1' }), { subId: 'a', until: T0 + 2 * H });
  assert.deepEqual(pool.limitFor({ convId: null }), { subId: null, until: 0 }); // b is open
  pool.markExhausted('b', T0 + H);
  assert.deepEqual(pool.limitFor({ convId: null }), { subId: 'b', until: T0 + H }); // frees up first
  assert.equal(state.claudePool.cursor, cursor, 'a peek does not move the round robin');
  assert.equal(Object.keys(state.claudePool.pins).length, 1);
});

test('priority: new sessions go to the first available account, the next one only while it is exhausted', () => {
  const { pool, tick } = make(['a', 'b', 'c'], { opts: { priority: ['b', 'a'] } });
  const held = Array.from({ length: 5 }, () => pool.acquire());
  assert.deepEqual(held.map(l => l.sub.id), ['b', 'b', 'b', 'b', 'b'], 'load does not matter');
  pool.markExhausted('b', T0 + 2 * H);
  assert.equal(pool.acquire().sub.id, 'a');
  pool.markExhausted('a', T0 + 3 * H);
  const last = pool.acquire();
  assert.equal(last.sub.id, 'c', 'an account outside the list comes last');
  assert.equal(last.allExhausted, false);
  pool.markExhausted('c', T0 + 4 * H);
  assert.equal(pool.acquire().allExhausted, true);
  tick(2 * H + 1);
  assert.equal(pool.acquire().sub.id, 'b', 'back to the first one after its reset');
});

test('priority does not move pinned sessions', () => {
  const { pool } = make(['a', 'b'], { opts: { priority: ['b'] }, state: { claudePool: { pins: { 'c-1': 'a' }, exhausted: {}, cursor: 0 } } });
  const l = pool.acquire({ convId: 'c-1' });
  assert.deepEqual([l.sub.id, l.how], ['a', 'pinned']);
  assert.equal(pool.pinnedTo('c-1'), 'a');
});

test('priority set by a button is saved, survives a restart, overrides the configuration and can be turned off', () => {
  const first = make(['a', 'b', 'c'], { opts: { priority: ['b', 'a'] } });
  assert.deepEqual(first.pool.priority(), ['b', 'a']);
  assert.equal(first.pool.prefer('nope'), false);
  assert.equal(first.pool.prefer('c'), true);
  assert.deepEqual(first.pool.priority(), ['c', 'b', 'a']);
  assert.ok(first.saves.n > 0);
  const again = make(['a', 'b', 'c'], { opts: { priority: ['b', 'a'] }, state: JSON.parse(JSON.stringify(first.state)) });
  assert.equal(again.pool.acquire().sub.id, 'c');
  assert.equal(again.pool.prefer(null), true);
  assert.deepEqual(again.pool.priority(), []);
  assert.deepEqual([0, 1].map(() => again.pool.acquire().sub.id).sort(), ['a', 'b'], 'balanced by load again');
  const gone = make(['a', 'b'], { state: { claudePool: { pins: {}, exhausted: {}, cursor: 0, priority: ['c', 'b'] } } });
  assert.deepEqual(gone.pool.priority(), ['b'], 'a removed account is ignored');
});

test('CLAUDE_SUB_PRIORITY is validated against the configured accounts', () => {
  const env = { CLAUDE_SUBSCRIPTIONS: 'default,second', CLAUDE_SUB_PRIORITY: ' second,default,other,second,Bad Id' };
  assert.deepEqual(parsePriority(env), { priority: ['second', 'default'], errors: ['CLAUDE_SUB_PRIORITY: unknown id other', 'CLAUDE_SUB_PRIORITY: duplicate id second', 'CLAUDE_SUB_PRIORITY: invalid id'] });
  assert.deepEqual(parsePriority({}), { priority: [], errors: [] });
  assert.ok(configErrors({ BOT_TOKEN: 'x', ...env }, { getExact: () => ({}) }).includes('CLAUDE_SUB_PRIORITY: unknown id other'));
});

test('priority is wired: the gateway passes the variable to the worker, /usage has the buttons', async () => {
  const { readFileSync } = await import('node:fs');
  const read = p => readFileSync(new URL(p, import.meta.url), 'utf8');
  assert.match(read('../src/gateway/gateway.mjs'), /'CLAUDE_SUB_PRIORITY'[^\]]*\]\.filter\(k=>process\.env\[k\]\)/);
  const bot = read('../src/bot/bot.mjs');
  assert.match(bot, /priority: claudePriority\.priority/);
  assert.match(bot, /usageButtons = \(\) => \(\{ inline_keyboard: \[\.\.\.priorityButtons\(\)/);
  assert.match(bot, /data\.startsWith\('subprio:'\)[\s\S]{0,160}claudePool\.prefer\(id\)/);
});

test('a disabled account never gets a new session, also when every other account is exhausted', () => {
  const { pool } = make(['a', 'b'], { opts: { disabled: ['b'] }, state: { claudePool: { pins: { old: 'b' }, exhausted: {}, cursor: 1, priority: ['b', 'a'] } } });
  assert.deepEqual(pool.priority(), ['a'], 'a saved priority cannot bring it back');
  assert.equal(pool.prefer('b'), false);
  assert.deepEqual(Array.from({ length: 4 }, () => pool.acquire().sub.id), ['a', 'a', 'a', 'a']);
  pool.markExhausted('a', T0 + H);
  const l = pool.acquire();
  assert.deepEqual([l.sub.id, l.allExhausted], ['a', true]);
  assert.deepEqual(pool.limitFor({}), { subId: 'a', until: T0 + H }, 'the task waits for the reset');
  const old = pool.acquire({ convId: 'old' });
  assert.deepEqual([old.sub.id, old.how], ['b', 'pinned'], 'a session already on it stays');
  assert.deepEqual(pool.snapshot().map(s => s.disabled), [false, true]);
  assert.equal(pool.accountFor({ only: ['b'] }), null, 'nor on another host');
  assert.equal(pool.acquire({ only: ['b'] }).sub.id, 'a');
});

test('CLAUDE_SUB_DISABLED: validated, case-insensitive, never disables everything; wired into bot and gateway', async () => {
  const env = { CLAUDE_SUBSCRIPTIONS: 'default,second', CLAUDE_SUB_DISABLED: 'Second,other' };
  assert.deepEqual(parseDisabled(env), { disabled: ['second'], errors: ['CLAUDE_SUB_DISABLED: unknown id other'] });
  assert.deepEqual(parseDisabled({ ...env, CLAUDE_SUB_DISABLED: 'default,second' }).disabled, []);
  assert.ok(configErrors({ BOT_TOKEN: 'x', ...env }, { getExact: () => ({}) }).includes('CLAUDE_SUB_DISABLED: unknown id other'));
  const { readFileSync } = await import('node:fs');
  const read = p => readFileSync(new URL(p, import.meta.url), 'utf8');
  assert.match(read('../src/gateway/gateway.mjs'), /'CLAUDE_SUB_DISABLED'\]\.filter/);
  const bot = read('../src/bot/bot.mjs');
  assert.match(bot, /disabled: claudeOff\.disabled/);
  assert.match(bot, /claudePool\.enabled\.includes\(s\) \|\| s\.id === claudePool\.reserveId\(\)\), homeDir/);
});

test('the reserve account: the bot never picks it, also when every other account is limited', () => {
  const { pool } = make(['a', 'b'], { opts: { reserve: 'b' }, state: { claudePool: { pins: { old: 'b' }, exhausted: {}, cursor: 1, priority: ['b', 'a'] } } });
  assert.deepEqual(pool.priority(), ['a']);
  assert.equal(pool.prefer('b'), false);
  assert.deepEqual([pool.disabled('b'), pool.disabledFor('old')], [false, false], 'a reserve is not a disabled account: its waiting work is kept');
  assert.deepEqual(Array.from({ length: 4 }, () => pool.acquire().sub.id), ['a', 'a', 'a', 'a'], 'new sessions');
  assert.equal(pool.acquire({ convId: 'old' }).sub.id, 'a', 'not even for a session that sits on it');
  pool.markExhausted('a', T0 + H);
  assert.equal(pool.acquire().sub.id, 'a');
  assert.equal(pool.freeSub(), null, 'leader moves and helper calls');
  assert.deepEqual(pool.limitFor({}), { subId: 'a', until: T0 + H }, 'waiting work waits for the ordinary account');
  assert.equal(pool.accountFor({ only: ['b'] }), null);
  assert.deepEqual(pool.snapshot().map(s => [s.reserve, s.disabled]), [[false, false], [true, false]]);
  const lease = pool.acquire({ use: 'b' });
  assert.deepEqual([lease.sub.id, lease.how], ['b', 'reserve'], 'only the owner button asks for it');
  assert.equal(pool.acquire({ use: 'a' }).how, 'new', 'use is only for the reserve');
});

test('CLAUDE_SUB_RESERVE: validated, never the only working account; the gateway passes it on', async () => {
  const env = { CLAUDE_SUBSCRIPTIONS: 'default,second', CLAUDE_SUB_RESERVE: 'Second' };
  assert.deepEqual(parseReserve(env), { reserve: 'second', errors: [] });
  assert.equal(parseReserve({ ...env, CLAUDE_SUB_DISABLED: 'second' }).reserve, null);
  assert.equal(parseReserve({ ...env, CLAUDE_SUB_DISABLED: 'default' }).reserve, null);
  assert.ok(configErrors({ BOT_TOKEN: 'x', ...env, CLAUDE_SUB_RESERVE: 'other' }, { getExact: () => ({}) }).includes('CLAUDE_SUB_RESERVE: unknown id other'));
  const { readFileSync } = await import('node:fs');
  assert.match(readFileSync(new URL('../src/gateway/gateway.mjs', import.meta.url), 'utf8'), /'CLAUDE_SUB_RESERVE'/);
});

test('a session on a disabled account is recognised', () => {
  const { pool } = make(['a', 'b'], { opts: { disabled: ['b'] }, state: { claudePool: { pins: { old: 'b', live: 'a' }, exhausted: {}, cursor: 0 } } });
  assert.deepEqual([pool.disabledFor('old'), pool.disabledFor('live'), pool.disabledFor('unknown')], [true, false, false]);
});

test('a session continued elsewhere leads to its newest successor, never back to a disabled or reserve account', () => {
  const { pool } = make(['a', 'b', 'c'], { opts: { disabled: ['b'], reserve: 'c' }, state: { claudePool: { pins: { old: 'b', mid: 'c', fresh: 'a', plain: 'a' }, exhausted: {}, cursor: 0 } } });
  assert.equal(pool.movedTo('old'), null, 'nothing recorded yet');
  pool.recordMove('old', 'mid');
  assert.equal(pool.movedTo('old'), null, 'the only successor sits on the reserve');
  pool.recordMove('mid', 'fresh');
  assert.equal(pool.movedTo('old'), 'fresh');
  pool.recordMove('plain', 'fresh');
  assert.equal(pool.movedTo('plain'), null, 'an ordinary session is left alone');
});
