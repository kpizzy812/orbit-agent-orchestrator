import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { randomBytes } from 'node:crypto';
import { isForwarded } from '../src/bot/forward-batch.mjs';
import { t as translate, data as langData } from '../src/i18n.mjs';

// Exercise the real handler gates without importing bot startup, env or transports.
const source = readFileSync(new URL('../src/bot/bot.mjs', import.meta.url), 'utf8');
function section(start, end) {
  const a = source.indexOf(start), b = source.indexOf(end, a);
  assert.ok(a >= 0 && b > a);
  return source.slice(a, b);
}
const handlers = [
  section('const ONBOARD_AGENTS', 'async function agyLoggedIn'),
  section('function setupStatus()', 'function saveOnboardingCredential'),
  section('async function handleCallback', "  if (data === 'voice_private'"), 'throw Error("callback escaped"); }',
  section('async function handleMessage', "  if (cmd === '/jarvis')"), 'throw Error("message escaped"); }',
  '({ handleMessage, handleCallback, clientLaunchFailure })',
].join('\n');

function worker(step, agentId = 'codex') {
  const state = { onboarding: { step, agentId }, currentAgent: agentId };
  const screens = [], calls = [], env = {};
  const api = runInNewContext(handlers, {
    orchestra: { autoEnable: async () => false }, DEFAULT_AGENT: 'agy',
    t: translate, langData, channel: null, inbox: { detach() {} }, promptDesk: { reply: async () => false }, state, randomBytes, isForwarded, CLIENT:true, ENV:{}, voiceKeys:{ get: () => '' }, shortcutTts:null, fish:null, TMA_URL:null, readiness:x=>x, readinessText:()=>'', escapeHtml:x=>x, OWNER_ID: 1, WORKER_MODE: true, ADMIN_MODE: false,
    setTimeout, clearTimeout, CALLBACK_ACK_MS: 0, getThreadId: () => 0, getCtx: () => ({}), saveState() {},
    registry: { list:()=>[], getExact: id => ({ id, name: id, resolvedBin: true }) },
    tg: async (method, p) => {
      if (method === 'editMessageText') screens.push(p);
      else assert.equal(method, 'answerCallbackQuery');
    },
    tgSend: async (_, __, text, opts) => screens.push({ text, ...opts }),
    listProjects: () => [], getJobKey: () => 'main', stopLoop: () => calls.push('loop'), stopJob: key => calls.push(key),
    getJobsInContext: () => [{ jobId: 7, jobKey: 'local' }],
    startCodexLogin: () => calls.push('login'), mainMenuPayload: () => ({ text: 'menu' }),
    agentEnv: () => env, isClaudeConfigured: () => false,
    addToBatch: (ctx, msg) => calls.push(`batch:${msg.text}`), resolveReplyTaskOpts: () => null, releaseOwn() {},
  });
  const from = { id: 1 }, chat = { id: 1, type: 'private' };
  return { state, screens, calls, env, failure: api.clientLaunchFailure,
    send: (text, target = chat, extra = {}) => api.handleMessage({ text, from, chat: target, ...extra }),
    click: data => api.handleCallback({ from, message: { chat }, data }),
    button: action => screens.at(-1).reply_markup.inline_keyboard.flat()
      .find(b => b.callback_data.startsWith(`ob:${action}:`)).callback_data,
  };
}

test('restart and stale actions refresh only; fresh device action starts once', async () => {
  const old = worker('auth');
  await old.send('/start');
  const w = worker('auth');
  for (const data of ['ob:paid', 'ob:device', old.button('device')]) {
    await w.click(data);
    assert.match(w.screens.at(-1).text, /codex/);
    assert.equal(w.state.onboarding.step, 'auth');
  }
  assert.deepEqual(w.calls, []);
  const fresh = w.button('device');
  await w.click(fresh);
  await w.click(fresh);
  await w.send('/onboarding');
  assert.equal(w.state.onboarding.step, 'device');
  assert.deepEqual(w.calls, ['login']);
});

test('reentry uses current agent; completed callbacks return menu', async () => {
  const w = worker('done');
  w.state.currentAgent = 'agy';
  await w.click('ob:agy');
  assert.equal(w.screens.at(-1).text, 'menu');
  await w.send('/onboarding');
  assert.equal(w.state.onboarding.agentId, 'agy');
  assert.equal(w.state.onboarding.step, 'auth');
});

test('only scoped stop reaches jobs; commands never become credentials', async () => {
  for (const step of ['token', 'agy_code']) {
    const w = worker(step, step === 'token' ? 'gemini' : 'agy');
    await w.send('/stop', { type: 'group', id: 1 });
    await w.send('/stop', { type: 'private', id: 2 });
    await w.send('/stopall');
    await w.send('/sh anything');
    await w.click('stopj:8');
    assert.deepEqual(w.calls, []);
    await w.send('/stop');
    await w.click('stopj:7');
    assert.deepEqual(w.calls, ['loop', 'main', 'local']);
    assert.equal(w.state.onboarding.step, step);
  }
});

test('missing local configuration blocks completion; presence does not prove subscription', async () => {
  for (const id of ['claude', 'gemini']) {
    const w = worker('auth', id);
    await w.send('/start');
    await w.click(w.button('ready'));
    assert.equal(w.state.onboarding.step, 'auth');
    if (id === 'gemini') {
      w.env.GEMINI_API_KEY = true;
      await w.click(w.button('ready'));
      assert.equal(w.state.onboarding.step, 'done');
      assert.match(w.screens.at(-1).text, /Subscription and limits are not verified/);
    }
  }
});

test('client launch failures classify without echoing diagnostics', () => {
  const { failure } = worker('done');
  for (const [err, expected] of [['401', /sign-in/], ['subscription', /subscription/], ['quota', /limit/], ['unknown', /administrator/]]) {
    const result = failure(`${err} PRIVATE`);
    assert.match(result, expected);
    assert.doesNotMatch(result, /PRIVATE|\/new/);
  }
});

test('forwarded or via_bot commands are content for the agent, never owner commands', async () => {
  const w = worker('done');
  const fwd = { forward_origin: { type: 'hidden_user', sender_user_name: 'x' } };
  for (const text of ['/stop', '/sh id', '!id', '/stopall']) await w.send(text, undefined, fwd);
  await w.send('/stop', undefined, { via_bot: { id: 9, is_bot: true } });
  await w.send('/stop', undefined, { forward_date: 1 });
  assert.deepEqual(w.calls, ['batch:/stop', 'batch:/sh id', 'batch:!id', 'batch:/stopall', 'batch:/stop', 'batch:/stop']);
  // While onboarding, forwards are dropped rather than queued for an agent that is not set up yet.
  const o = worker('token', 'gemini');
  await o.send('/stop', undefined, fwd);
  assert.deepEqual(o.calls, []);
  // The owner's own /stop still works.
  await w.send('/stop');
  assert.deepEqual(w.calls.slice(-2), ['loop', 'main']);
});
