import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClaudePool } from '../src/agents/claude-pool.mjs';
import { createLeaderAccount, reseatTask, seatable } from '../src/orchestra/leader-account.mjs';
import { connectOrchestra } from '../src/orchestra/orchestra-bot.mjs';

process.env.ORBIT_LANG = 'en';

const subs = [{ id: 'default', configDir: '/a', token: null }, { id: 'marc', configDir: '/b', token: null }, { id: 'zed', configDir: '/c', token: null }];
const makePool = (state, priority = []) => createClaudePool({ subs, priority, getState: () => state });

test('the free account follows the priority and skips limited ones', () => {
  const pool = makePool({}, ['marc']);
  assert.equal(pool.freeSub(), 'marc');
  assert.equal(pool.freeSub('marc'), 'default');
  pool.markExhausted('marc');
  pool.markExhausted('default');
  assert.equal(pool.freeSub(), 'zed');
  pool.markExhausted('zed');
  assert.equal(pool.freeSub(), null);
});

test('a move starts a new leader session and remembers the account while it is free', () => {
  const state = { orchestra: { convId: 'c1', generation: 'g' } };
  const pool = makePool(state);
  pool.acquire({ convId: 'c1', only: ['default'] });
  const account = createLeaderAccount({ pool, getOrchestra: () => state.orchestra });
  assert.equal(account.seat('nope'), false);
  assert.equal(account.seat('marc'), true);
  assert.deepEqual([state.orchestra.convId, state.orchestra.generation, state.orchestra.seat], [null, 'g', 1]);
  assert.equal(account.current(), 'marc');
  assert.deepEqual(account.only(), ['marc']);
  pool.markExhausted('marc');
  assert.equal(account.only(), undefined);
});

test('calls and forked turns are not moved; a cut-off turn gets its original request back', () => {
  assert.equal(seatable({ orchestra: { leader: true } }), true);
  for (const meta of [{ leader: true, callLane: true }, { leader: true, forkTurn: true }, {}]) assert.equal(seatable({ orchestra: meta }), false);
  assert.equal(reseatTask({ prompt: 'ask', explicitConvId: 'c' }).prompt, 'ask');
  const next = reseatTask({ prompt: 'continue', originalPrompt: 'ask', quotaContinuation: true, explicitConvId: 'c' });
  assert.equal(next.explicitConvId, null);
  assert.equal(next.quotaContinuation, false);
  assert.match(next.prompt, /cut off[\s\S]*ask$/);
});

test('menu and limit notice: pick the Claude account; a limited one is refused', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'orch-seat-'));
  const state = { onboarding: { step: 'done' }, contexts: {}, jobs: {}, history: {} };
  const sent = [], edited = [], used = [];
  let accounts = [{ id: 'default', until: 5000, current: true }, { id: 'marc', until: null, current: false }];
  const agent = { id: 'claude', name: 'Claude Code', shortName: 'Claude', resolvedBin: '/bin/claude' };
  const api = connectOrchestra({
    state, dir, owner: 42, save: () => {}, getCtx: () => ({ chatId: 42, threadId: 0, projectKey: 'app', agentId: 'claude' }),
    getJobKey: () => 'k', getProjectDir: p => `/p/${p}`, registry: { list: () => [agent], getExact: () => agent }, listProjects: () => ['app'],
    activeJobs: new Map(), enqueueTask: () => ({}), stopJob: () => true, createProjectTopic: async () => ({}), topicDeepLink: () => null,
    accounts: { list: () => accounts, use: id => used.push(id) }, formatReset: () => '16:20',
    tgSend: async (chatId, threadId, text, extra = {}) => { sent.push({ text, ...extra }); return { message_id: sent.length }; },
  });
  t.after(() => { api.close(); rmSync(dir, { recursive: true, force: true }); });
  const ctx = { chatId: 42, threadId: 0, projectKey: 'app', agentId: 'claude' };
  await api.command(ctx, '/orchestrator', 'on');
  const press = async (message, label) => {
    const button = message.reply_markup.inline_keyboard.flat().find(b => b.text.includes(label));
    assert.ok(button, label);
    await api.callback(ctx, button.callback_data, view => { edited.push(view); return true; }, 42, 1);
    return edited.at(-1) || sent.at(-1);
  };

  await api.notifyLimit(ctx, { agentId: 'claude', limitKind: 'five_hour', until: 5000, actor: 42, account: 'default' });
  assert.match(sent.at(-1).text, /Claude \(default\) 5-hour limit/);
  const page = await press(sent.at(-1), 'Switch Claude account');
  assert.match(page.text, /default: at its limit until 16:20/);

  assert.match((await press(page, 'marc')).text, /now uses the Claude account marc/);
  assert.deepEqual(used, ['marc']);
  accounts = [{ id: 'default', until: 5000, current: false }, { id: 'marc', until: null, current: true }];
  await api.command(ctx, '/orchestrator', '');
  const list = await press(sent.at(-1), 'Claude account');
  assert.match((await press(list, 'default')).text, /at its limit\. Pick a free one/);
  assert.deepEqual(used, ['marc']);

  // Every account limited: the notice stays as before (queue and provider choice only).
  accounts = accounts.map(a => ({ ...a, until: 9000 }));
  await api.notifyLimit(ctx, { agentId: 'claude', limitKind: 'weekly', until: 9000, actor: 42, account: 'marc' });
  assert.doesNotMatch(JSON.stringify(sent.at(-1).reply_markup || {}), /orch:accounts/);
});
