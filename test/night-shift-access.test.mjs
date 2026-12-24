// The access boundary of the night shift: who may start it and, above all, who may open the reserve Claude account.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.ORBIT_LANG = 'en';
const { createOrchestra } = await import('../src/orchestra/orchestra.mjs');
const { createClaudePool, GRANT_MAX_MS } = await import('../src/agents/claude-pool.mjs');

const HOUR = 3_600_000;
const START = Date.UTC(2026, 6, 1, 22, 0);

function harness(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-access-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let clock = START;
  const state = { onboarding: { step: 'done' }, jobs: {} };
  const sent = [];
  const pool = createClaudePool({ subs: [{ id: 'main', configDir: dir + '/a', token: null }, { id: 'spare', configDir: dir + '/b', token: null }], reserve: 'spare', getState: () => state, now: () => clock });
  const bus = createOrchestra({ state, dir, owner: 42, now: () => clock, save() {}, agents: () => ['claude'], projects: () => ['app', 'other'], sessions: () => [],
    memory: { context: () => '', tool: () => ({ items: [] }), finish() {} }, scheduler: { list: () => [], tick() {}, observe() {} }, shiftHost: { hold: () => null },
    async submit(dest, text, meta) { sent.push({ dest, text, meta }); return { taskId: sent.length }; },
    accounts: { manual: () => ({ reserve: 'spare', primary: 'main' }), grant: { reserve: () => pool.reserveId(), until: () => pool.grantUntil(), set: until => pool.setGrant(until) } } });
  bus.configure({ chatId: 42, threadId: 0, agent: 'claude' });
  const route = extra => ({ generation: state.orchestra.generation, leader: true, ownerAsked: true, ...extra });
  return { bus, state, pool, sent, route, advance: ms => { clock += ms; }, clock: () => clock };
}

const strangers = {
  'a turn the owner did not write': { ownerAsked: undefined },
  'an automatic wake-up': { automatic: true },
  'a wake-up that claims the owner': { automatic: true, ownerAsked: true, deliveryId: 'timer-1' },
  'a delivery': { deliveryId: 'd1' },
  'a worker report': { workerNotice: true },
  'a message from another session': { from: 'worker-1' },
  'a meeting': { meeting: 'm1' },
  'a turn with a forwarded message in it': { foreign: true },
  'a voice call': { voice: true },
  'Siri': { shortcutId: 'x' },
  'the planner heartbeat': { heartbeat: true, automatic: true },
  'a worker': { leader: false, projectKey: 'app', agentId: 'claude' },
  'a backlog executor': { leader: false, projectKey: 'app', agentId: 'claude', backlogRun: 'r1', automatic: true },
  'a route of an ended term': { generation: 'old', mandate: 'old' },
};

for (const [who, extra] of Object.entries(strangers)) {
  test(`${who} can neither open the reserve account nor start or stop a shift`, async t => {
    const h = harness(t);
    for (const args of [{ op: 'accounts', until: '10:00' }, { op: 'start', until: '08:00' }, { op: 'stop' }, { op: 'accounts', until: 'off' }]) {
      await assert.rejects(h.bus.tool(h.route(extra), { action: 'shift', ...args }), undefined, JSON.stringify(args));
    }
    assert.equal(h.pool.grantUntil(), 0);
    assert.equal(h.state.claudePool?.grant, undefined);
    assert.equal(h.state.orchestra.shift, undefined);
  });
}

test('the owner opens the reserve for a time in the own turn; it ends by itself and can be taken back', async t => {
  const h = harness(t);
  await h.bus.tool(h.route(), { action: 'shift', op: 'start', until: '08:00' });
  assert.equal(h.pool.grantUntil(), 0, 'starting a shift alone never opens the reserve');
  const view = await h.bus.tool(h.route(), { action: 'shift', op: 'accounts', until: '10:00' });
  assert.equal(view.reserve.account, 'spare');
  assert.equal(new Date(h.pool.grantUntil()).toISOString(), '2026-07-02T10:00:00.000Z');
  h.advance(11 * HOUR + 59 * 60_000);
  assert.ok(h.pool.grantUntil());
  h.advance(60_000);
  assert.equal(h.pool.grantUntil(), 0, 'over at the named minute, with nobody doing anything');

  const again = harness(t);
  await again.bus.tool(again.route(), { action: 'shift', op: 'accounts', until: '10:00' });
  await again.bus.tool(again.route(), { action: 'shift', op: 'accounts', until: 'off' });
  assert.equal(again.pool.grantUntil(), 0);
});

test('ending the shift, or switching autonomy or the orchestrator off, closes the reserve too', async t => {
  for (const end of [h => h.bus.tool(h.route(), { action: 'shift', op: 'stop' }), h => h.bus.autonomy.toggle(false), h => h.bus.disable()]) {
    const h = harness(t);
    await h.bus.tool(h.route(), { action: 'shift', op: 'start', until: '08:00' });
    await h.bus.tool(h.route(), { action: 'shift', op: 'accounts', until: '10:00' });
    assert.ok(h.pool.grantUntil());
    await end(h);
    assert.equal(h.pool.grantUntil(), 0);
    assert.equal(h.bus.autonomy.shift.active(), false);
  }
});

test('a tool call cannot smuggle the marks of the shift into a task; the engine sets them itself', async t => {
  const h = harness(t);
  const delegate = extra => h.bus.tool(h.route(extra), { action: 'delegate', project: 'app', agent: 'claude', text: 'Refactor the settings page', shift: 'fake', preferReserve: true, paceAccount: 'spare' });
  await delegate();
  assert.equal(h.sent[0].meta.shift, undefined);
  assert.equal(h.sent[0].meta.preferReserve, undefined);
  assert.equal(h.sent[0].meta.paceAccount, undefined);
  await h.bus.tool(h.route(), { action: 'shift', op: 'start', until: '08:00', projects: ['app'] });
  // A wake-up of the orchestrator during the shift hands out work of the shift, but gets no right to the account itself.
  await delegate({ ownerAsked: undefined, automatic: true, deliveryId: 'timer-2' });
  assert.equal(h.sent[1].meta.shift, h.state.orchestra.shift.id);
  assert.equal(h.sent[1].meta.preferReserve, undefined);
  assert.equal(h.pool.grantUntil(), 0);
  await h.bus.tool(h.route(), { action: 'delegate', project: 'other', agent: 'claude', text: 'Refactor the settings page' });
  assert.equal(h.sent[2].meta.shift, undefined, 'a project outside the shift');
});

test('the pool keeps the permission narrow: the right account, at most a day, no stored nonsense', () => {
  let clock = START;
  const state = {};
  const subs = ['main', 'spare', 'third'].map(id => ({ id, configDir: `/nowhere/${id}`, token: null }));
  const make = reserve => createClaudePool({ subs, reserve, getState: () => state, now: () => clock });
  const pool = make('spare');
  for (const bad of [START, START - 1, START + GRANT_MAX_MS + 1, Infinity, NaN, '10:00', undefined]) assert.equal(pool.setGrant(bad), false, String(bad));
  assert.equal(pool.grantUntil(), 0);
  assert.equal(pool.setGrant(START + HOUR), true);
  assert.equal(pool.grantUntil(), START + HOUR);
  // The permission changes nothing in what the pool picks by itself.
  assert.equal(pool.usable('spare'), false);
  for (let i = 0; i < 6; i++) assert.notEqual(pool.acquire().sub.id, 'spare');
  assert.notEqual(pool.freeSub('main'), 'spare');
  assert.equal(make('third').grantUntil(), 0, 'given for another account');
  assert.equal(make(null).grantUntil(), 0);
  assert.equal(make(null).setGrant(START + HOUR), false);
  state.claudePool.grant.until = START + 48 * HOUR;
  assert.equal(pool.grantUntil(), 0, 'a value longer than a day is not believed');
  state.claudePool.grant.until = START + HOUR;
  clock = START + HOUR;
  assert.equal(pool.grantUntil(), 0);
});

// ---- Found by the independent review of the shift ----
test('a permission given without a shift, or left after its end, is closed by off and stop as well', async t => {
  for (const end of [h => h.bus.tool(h.route(), { action: 'shift', op: 'stop' }), h => h.bus.autonomy.toggle(false), h => h.bus.disable()]) {
    const alone = harness(t);
    await alone.bus.tool(alone.route(), { action: 'shift', op: 'accounts', until: '10:00' });
    await end(alone);
    assert.equal(alone.pool.grantUntil(), 0, 'given without a shift');

    const after = harness(t);
    await after.bus.tool(after.route(), { action: 'shift', op: 'start', until: '08:00' });
    await after.bus.tool(after.route(), { action: 'shift', op: 'accounts', until: '10:00' });
    after.advance(10 * HOUR + 60_000); // the shift is over by itself, the permission is not
    assert.ok(after.pool.grantUntil());
    await end(after);
    assert.equal(after.pool.grantUntil(), 0, 'after the end of the shift');
  }
});

test('a server clock turned back does not lengthen the permission, also across a restart', () => {
  let clock = START;
  const state = {};
  const subs = ['main', 'spare'].map(id => ({ id, configDir: `/nowhere/${id}`, token: null }));
  const make = () => createClaudePool({ subs, reserve: 'spare', getState: () => state, now: () => clock });
  const pool = make();
  pool.setGrant(START + 4 * HOUR);
  clock += 3 * HOUR;
  assert.ok(pool.grantUntil());
  clock -= 30_000; // an ordinary correction of the clock
  assert.ok(pool.grantUntil());
  clock -= 2 * HOUR;
  assert.equal(pool.grantUntil(), 0);
  clock += 2 * HOUR;
  assert.equal(pool.grantUntil(), 0, 'closed for good, only the owner opens it again');
  pool.setGrant(clock + HOUR);
  clock -= 2 * HOUR;
  assert.equal(make().grantUntil(), 0, 'the clock is before the moment the permission was given');
});

test('a clock turned back while the bot was down does not give the used hours back', () => {
  let clock = START, saves = 0;
  const state = {};
  const subs = ['main', 'spare'].map(id => ({ id, configDir: `/nowhere/${id}`, token: null }));
  const make = () => createClaudePool({ subs, reserve: 'spare', getState: () => state, save: () => { saves++; }, now: () => clock });
  let pool = make();
  pool.setGrant(START + 10 * HOUR);
  for (let i = 0; i < 9 * 60; i++) { clock += 60_000; assert.ok(pool.grantUntil()); }
  assert.ok(saves < 9 * 60 / 4, 'the state is not written at every look');
  pool = make();
  assert.ok(pool.grantUntil(), 'an ordinary restart keeps it');
  clock -= 7 * HOUR; // still after the moment it was given
  assert.equal(make().grantUntil(), 0);
});
