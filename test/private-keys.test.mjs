import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHmac } from 'node:crypto';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { createVastKeyStore, resolveVastEnvPath } from '../src/private/vast-keys.mjs';
import { createSecretInput } from '../src/private/secret-input.mjs';
import { createTmaServer } from '../src/miniapp/tma-server.mjs';
import { recoveryEntries } from '../src/gateway/gateway-policy.mjs';

const FAKE_VAST_KEY = 'fake_vast_key_0123456789abcdef';
const FAKE_VAST_KEY_2 = 'fake_vast_key_fedcba9876543210';
const FAKE_HF_TOKEN = 'fake_hf_token_0123456789abcdef';

function tempDir(t, prefix = 'orbit-keys-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeHarness(t, opts = {}) {
  const dir = tempDir(t);
  const envFile = path.join(dir, 'vast.env');
  const store = opts.store || createVastKeyStore({ filePath: envFile });
  const state = opts.state || { secretInput: null };
  let nowVal = opts.nowStart ?? 1_000_000;
  let saves = 0;
  const deleted = [];
  const notices = [];
  const logs = [];
  const timers = [];
  let failDelete = Boolean(opts.failDelete);
  let deleteGate = null;

  const ctrl = createSecretInput({
    state,
    saveNow: () => { saves++; },
    store,
    ownerId: opts.ownerId ?? 123,
    isTrusted: opts.isTrusted ?? true,
    tmaUrl: opts.tmaUrl ?? '',
    vastRunning: opts.vastRunning ?? (() => false),
    deleteMessage: async (chatId, messageId) => {
      deleted.push({ chatId, messageId });
      if (deleteGate) await deleteGate;
      if (failDelete) throw new Error('Telegram deleteMessage failed');
    },
    notify: async (chatId, threadId, text, extra) => {
      notices.push({ chatId, threadId, text, extra });
    },
    log: entry => logs.push(entry),
    now: () => nowVal,
    setTimer: (fn, ms) => {
      const handle = { fn, ms, at: nowVal + ms, cleared: false };
      timers.push(handle);
      return handle;
    },
    clearTimer: handle => { if (handle) handle.cleared = true; },
    timeoutMs: opts.timeoutMs ?? 120_000,
    guardMs: opts.guardMs ?? 600_000,
  });

  const advance = ms => {
    nowVal += ms;
    for (const handle of [...timers]) {
      if (!handle.cleared && handle.at <= nowVal) {
        handle.cleared = true;
        handle.fn();
      }
    }
  };

  return {
    dir, envFile, store, state, ctrl, deleted, notices, logs, timers, advance,
    get saves() { return saves; },
    setFailDelete(v) { failDelete = v; },
    setDeleteGate(p) { deleteGate = p; },
    setNow(v) { nowVal = v; },
  };
}

const privCtx = (id = 123) => ({ chat: { id, type: 'private' }, from: { id }, threadId: 0 });
const groupCtx = (id = 123) => ({ chat: { id: -100, type: 'supergroup' }, from: { id }, threadId: 5 });
const privMsg = (text, id = 10, extra = {}) => ({ message_id: id, chat: { id: 123, type: 'private' }, from: { id: 123 }, text, ...extra });

// --- 1. Protected storage ---

test('vastKeyStore stores keys atomically with 0600 perms, preserves other vars and reports boolean status only', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'nested', 'vast.env');
  const store = createVastKeyStore({ filePath: file });

  assert.deepEqual(store.status(), { readable: true, exists: false, vast: false, hf: false });

  // Pre-seed comments and BUDGET_USD to verify they survive updates.
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, '# Vast settings\nBUDGET_USD=15\n', { mode: 0o600 });

  const st1 = store.set('VAST_API_KEY', FAKE_VAST_KEY);
  assert.deepEqual(st1, { readable: true, exists: true, vast: true, hf: false });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.ok(!JSON.stringify(st1).includes(FAKE_VAST_KEY));

  const st2 = store.set('HF_TOKEN', FAKE_HF_TOKEN);
  assert.deepEqual(st2, { readable: true, exists: true, vast: true, hf: true });
  assert.ok(!JSON.stringify(st2).includes(FAKE_HF_TOKEN));

  // Update replaces in place without duplicate lines.
  store.set('VAST_API_KEY', FAKE_VAST_KEY_2);
  const content = fs.readFileSync(file, 'utf8');
  assert.match(content, /^# Vast settings$/m);
  assert.match(content, /^BUDGET_USD=15$/m);
  assert.equal((content.match(/^VAST_API_KEY=/gm) || []).length, 1);
  assert.ok(content.includes(`VAST_API_KEY=${FAKE_VAST_KEY_2}`));
  assert.ok(!content.includes(FAKE_VAST_KEY));
  assert.ok(content.includes(`HF_TOKEN=${FAKE_HF_TOKEN}`));

  // Clear removes only the requested key.
  const st3 = store.clear('HF_TOKEN');
  assert.deepEqual(st3, { readable: true, exists: true, vast: true, hf: false });
  const afterClear = fs.readFileSync(file, 'utf8');
  assert.ok(!afterClear.includes('HF_TOKEN'));
  assert.ok(afterClear.includes('BUDGET_USD=15'));
  assert.ok(afterClear.includes(`VAST_API_KEY=${FAKE_VAST_KEY_2}`));
});

test('vastKeyStore rejects invalid formats, unknown keys, symlinks and never echoes values in errors', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'vast.env');
  const store = createVastKeyStore({ filePath: file });

  for (const bad of ['', 'short', 'has space here', 'line1\nline2', '/menu', 'key;rm -rf /', 'bad"quote', 'a'.repeat(513)]) {
    assert.throws(() => store.set('VAST_API_KEY', bad), err => {
      assert.equal(err.code, 'EINVAL');
      assert.ok(!String(err.message).includes(bad) || !bad);
      return true;
    });
  }
  assert.throws(() => store.set('BOT_TOKEN', FAKE_VAST_KEY), err => err.code === 'EINVAL');
  assert.throws(() => resolveVastEnvPath('relative/vast.env'), err => err.code === 'EINVAL');

  // Symlink target must be refused on both read and write.
  const real = path.join(dir, 'real.env');
  fs.writeFileSync(real, 'VAST_API_KEY=fake_vast_key_00000000\n', { mode: 0o600 });
  fs.symlinkSync(real, file);
  const st = store.status();
  assert.equal(st.readable, false);
  assert.equal(st.vast, false);
  assert.throws(() => store.set('VAST_API_KEY', FAKE_VAST_KEY), err => {
    assert.equal(err.code, 'ELOOP');
    assert.ok(!String(err.message).includes(FAKE_VAST_KEY));
    return true;
  });
});

// --- 2. One-time secret input controller ---

test('only trusted owner in private chat can view keys or arm input; groups and guests are denied', async (t) => {
  const guest = makeHarness(t, { isTrusted: false });
  assert.match(guest.ctrl.settingsMenu(privCtx()).text, /administrator only/i);
  assert.match(guest.ctrl.keysMenu(privCtx()).text, /administrator only/i);
  assert.equal(guest.ctrl.arm('vast', privCtx()).ok, false);
  assert.equal(await guest.ctrl.interceptMessage(privMsg(FAKE_VAST_KEY)), false);

  const owner = makeHarness(t, { isTrusted: true });
  const grpSettings = owner.ctrl.settingsMenu(groupCtx());
  assert.match(grpSettings.text, /private chat/i);
  assert.ok(!grpSettings.reply_markup.inline_keyboard.flat().some(b => b.callback_data === 'settings:keys'));
  const grpKeys = await owner.ctrl.act(groupCtx(), 'settings:keys');
  assert.match(grpKeys.toast, /private chat/i);
  assert.equal(owner.ctrl.arm('vast', groupCtx()).ok, false);

  // Armed in private chat: group messages are NOT intercepted.
  assert.equal(owner.ctrl.arm('vast', privCtx()).ok, true);
  assert.equal(await owner.ctrl.interceptMessage({ message_id: 99, chat: { id: -100, type: 'supergroup' }, from: { id: 123 }, text: 'normal group chat' }), false);
  assert.equal(owner.deleted.length, 0);
});

test('one-time input saves dummy Vast & HF keys, deletes message immediately, hides values and disarms', async (t) => {
  const h = makeHarness(t, { tmaUrl: 'https://example.org', vastRunning: () => true });

  // Settings -> Keys shows secure form button and status without values.
  const keysScreen = await h.ctrl.act(privCtx(), 'settings:keys');
  const buttons = keysScreen.payload.reply_markup.inline_keyboard.flat();
  assert.ok(buttons.some(b => b.web_app?.url === 'https://example.org/keys.html'));
  assert.match(keysScreen.payload.text, /VAST_API_KEY.*not configured/);

  // Arm VAST_API_KEY.
  const armed = await h.ctrl.act(privCtx(), 'settings:keys:set:vast');
  assert.equal(h.state.secretInput.status, 'armed');
  assert.equal(h.state.secretInput.key, 'VAST_API_KEY');
  assert.ok(!JSON.stringify(h.state).includes(FAKE_VAST_KEY));
  assert.match(armed.payload.text, /One-time input/);

  // Send dummy key -> intercepted, immediately deleted, saved, status reported without value.
  const handled = await h.ctrl.interceptMessage(privMsg(FAKE_VAST_KEY, 41));
  assert.equal(handled, true);
  assert.deepEqual(h.deleted, [{ chatId: 123, messageId: 41 }]);
  assert.equal(h.state.secretInput, null);
  assert.deepEqual(h.store.status(), { readable: true, exists: true, vast: true, hf: false });
  assert.ok(fs.readFileSync(h.envFile, 'utf8').includes(`VAST_API_KEY=${FAKE_VAST_KEY}`));
  assert.match(h.notices.at(-1).text, /saved to protected storage/i);
  assert.match(h.notices.at(-1).text, /next Vast start/i);
  assert.ok(!JSON.stringify(h.notices).includes(FAKE_VAST_KEY));
  assert.ok(!JSON.stringify(h.logs).includes(FAKE_VAST_KEY));
  assert.ok(!JSON.stringify(h.state).includes(FAKE_VAST_KEY));

  // Strictly one-time: follow-up message is NOT intercepted.
  assert.equal(await h.ctrl.interceptMessage(privMsg('normal prompt', 42)), false);
  assert.equal(h.deleted.length, 1);

  // Set HF_TOKEN, then delete it via inline button.
  await h.ctrl.act(privCtx(), 'settings:keys:set:hf');
  assert.equal(await h.ctrl.interceptMessage(privMsg(FAKE_HF_TOKEN, 43)), true);
  assert.equal(h.store.status().hf, true);
  assert.ok(!JSON.stringify(h.notices).includes(FAKE_HF_TOKEN));

  const removed = await h.ctrl.act(privCtx(), 'settings:keys:del:hf');
  assert.match(removed.toast, /removed/i);
  assert.equal(h.store.status().hf, false);
});

test('cancel button and /cancel abort cleanly and restore normal chat', async (t) => {
  const h = makeHarness(t);
  await h.ctrl.act(privCtx(), 'settings:keys:set:vast');
  const cancelled = await h.ctrl.act(privCtx(), 'settings:keys:cancel');
  assert.match(cancelled.toast, /cancelled/i);
  assert.equal(h.state.secretInput, null);
  assert.equal(await h.ctrl.interceptMessage(privMsg('hello', 1)), false);

  await h.ctrl.act(privCtx(), 'settings:keys:set:hf');
  assert.equal(await h.ctrl.interceptMessage(privMsg('/cancel', 2)), true);
  assert.equal(h.deleted.length, 0);
  assert.equal(h.state.secretInput, null);
  assert.match(h.notices.at(-1).text, /cancelled/i);
  assert.equal(await h.ctrl.interceptMessage(privMsg('hello again', 3)), false);
});

test('immediate auto-delete runs even on invalid format, media, forwarded message, or storage failure', async (t) => {
  const h = makeHarness(t);

  // Invalid format
  h.ctrl.arm('vast', privCtx());
  assert.equal(await h.ctrl.interceptMessage(privMsg('not a valid key with spaces', 51)), true);
  assert.deepEqual(h.deleted.at(-1), { chatId: 123, messageId: 51 });
  assert.equal(h.store.status().vast, false);
  assert.match(h.notices.at(-1).text, /Invalid key format/i);
  assert.ok(!h.notices.at(-1).text.includes('not a valid key'));

  // Forwarded message
  h.ctrl.arm('vast', privCtx());
  assert.equal(await h.ctrl.interceptMessage(privMsg(FAKE_VAST_KEY, 52, { forward_date: 12345 })), true);
  assert.deepEqual(h.deleted.at(-1), { chatId: 123, messageId: 52 });
  assert.equal(h.store.status().vast, false);
  assert.match(h.notices.at(-1).text, /forwarded/i);

  // Photo without text
  h.ctrl.arm('vast', privCtx());
  assert.equal(await h.ctrl.interceptMessage({ message_id: 53, chat: { id: 123, type: 'private' }, from: { id: 123 }, photo: [{ file_id: 'p' }] }), true);
  assert.deepEqual(h.deleted.at(-1), { chatId: 123, messageId: 53 });
  assert.equal(h.store.status().vast, false);

  // Storage write error (symlink sabotage)
  const target = path.join(h.dir, 'decoy.env');
  fs.writeFileSync(target, '');
  fs.symlinkSync(target, h.envFile);
  h.ctrl.arm('vast', privCtx());
  assert.equal(await h.ctrl.interceptMessage(privMsg(FAKE_VAST_KEY, 54)), true);
  assert.deepEqual(h.deleted.at(-1), { chatId: 123, messageId: 54 });
  assert.match(h.notices.at(-1).text, /Could not save.*ELOOP/i);
  assert.ok(!JSON.stringify(h.notices).includes(FAKE_VAST_KEY));
  assert.ok(!JSON.stringify(h.logs).includes(FAKE_VAST_KEY));
});

test('deleteMessage failure warns the owner loudly and refuses to save', async (t) => {
  const h = makeHarness(t, { failDelete: true });
  h.ctrl.arm('vast', privCtx());
  assert.equal(await h.ctrl.interceptMessage(privMsg(FAKE_VAST_KEY, 61)), true);
  assert.deepEqual(h.deleted, [{ chatId: 123, messageId: 61 }]);
  assert.equal(h.store.status().vast, false);
  assert.match(h.notices.at(-1).text, /Could not delete your message.*manually/i);
  assert.match(h.notices.at(-1).text, /not saved/i);
  assert.ok(!JSON.stringify(h.notices).includes(FAKE_VAST_KEY));
});

test('timeout triggers leak-protection quarantine: late key is deleted, not saved, and never reaches agents', async (t) => {
  const h = makeHarness(t, { timeoutMs: 5000, guardMs: 60_000 });
  h.ctrl.arm('vast', privCtx());
  h.advance(5000);

  assert.equal(h.state.secretInput.status, 'expired');
  assert.match(h.notices.at(-1).text, /timed out/i);

  // Owner pastes key 1 second late -> caught, deleted, NOT saved!
  assert.equal(await h.ctrl.interceptMessage(privMsg(FAKE_VAST_KEY, 71)), true);
  assert.deepEqual(h.deleted, [{ chatId: 123, messageId: 71 }]);
  assert.equal(h.store.status().vast, false);
  assert.equal(h.state.secretInput, null);
  assert.match(h.notices.at(-1).text, /already timed out.*deleted.*not saved/i);
  assert.ok(!JSON.stringify(h.notices).includes(FAKE_VAST_KEY));

  // If timer had not fired yet but clock passed expiresAt, still fails closed!
  h.ctrl.arm('hf', privCtx());
  h.setNow(h.state.secretInput.expiresAt + 100);
  h.setFailDelete(true);
  assert.equal(await h.ctrl.interceptMessage(privMsg(FAKE_HF_TOKEN, 72)), true);
  assert.equal(h.store.status().hf, false);
  assert.match(h.notices.at(-1).text, /Could not delete your message/i);
  assert.match(h.notices.at(-1).text, /already timed out/i);

  // Quarantine expires automatically after guardMs if user doesn't send anything.
  h.setFailDelete(false);
  h.ctrl.arm('vast', privCtx());
  h.advance(5000);
  assert.equal(h.state.secretInput.status, 'expired');
  h.advance(60_000);
  assert.equal(h.state.secretInput, null);
});

test('restart while armed fails closed into post-restart quarantine and blocks late secrets', async (t) => {
  const dir = tempDir(t);
  const envFile = path.join(dir, 'vast.env');
  const persistedState = { secretInput: null };

  // Process 1 arms input and exits abruptly.
  const p1 = makeHarness(t, { state: persistedState, store: createVastKeyStore({ filePath: envFile }) });
  p1.ctrl.arm('vast', privCtx());
  assert.equal(persistedState.secretInput.status, 'armed');
  p1.ctrl.close();

  // Process 2 boots with the same persisted state.
  const p2 = makeHarness(t, { state: persistedState, store: createVastKeyStore({ filePath: envFile }) });
  p2.ctrl.onBoot();
  assert.equal(persistedState.secretInput.status, 'interrupted');
  assert.match(p2.notices.at(-1).text, /restarted.*cancelled for safety/i);

  // Owner pastes key right after restart -> intercepted, deleted, NOT saved!
  assert.equal(await p2.ctrl.interceptMessage(privMsg(FAKE_VAST_KEY, 81)), true);
  assert.deepEqual(p2.deleted, [{ chatId: 123, messageId: 81 }]);
  assert.equal(p2.store.status().vast, false);
  assert.equal(persistedState.secretInput, null);
  assert.match(p2.notices.at(-1).text, /cancelled by a bot restart.*deleted.*not saved/i);
  assert.ok(!JSON.stringify(p2.notices).includes(FAKE_VAST_KEY));
});

test('concurrent message arriving during async delete is also caught and deleted', async (t) => {
  const h = makeHarness(t);
  let release;
  h.setDeleteGate(new Promise(resolve => { release = resolve; }));
  h.ctrl.arm('vast', privCtx());

  const first = h.ctrl.interceptMessage(privMsg(FAKE_VAST_KEY, 91));
  const second = h.ctrl.interceptMessage(privMsg(FAKE_VAST_KEY_2, 92));
  release();
  assert.equal(await first, true);
  assert.equal(await second, true);
  assert.deepEqual(h.deleted.map(d => d.messageId), [91, 92]);
  // Only first key saved, second was rejected and deleted.
  assert.ok(fs.readFileSync(h.envFile, 'utf8').includes(`VAST_API_KEY=${FAKE_VAST_KEY}`));
  assert.ok(!fs.readFileSync(h.envFile, 'utf8').includes(FAKE_VAST_KEY_2));
});

// --- 3. Secure Mini App form API (no secret in chat) ---

test('Mini App /api/private/keys enforces owner auth, sets/clears dummy keys and never returns values', async (t) => {
  const dir = tempDir(t);
  const envFile = path.join(dir, 'vast.env');
  const store = createVastKeyStore({ filePath: envFile });
  const token = '123456:fake_bot_token_for_tma_tests_0123456789';
  const sign = user => {
    const p = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify(user), query_id: 'q' });
    const check = [...p.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('\n');
    const secret = createHmac('sha256', 'WebAppData').update(token).digest();
    p.set('hash', createHmac('sha256', secret).update(check).digest('hex'));
    return p.toString();
  };
  let disarmedKey = null;
  const server = createTmaServer({
    botToken: token,
    ownerId: 7,
    webDir: path.resolve('src/miniapp/web'),
    api: {
      privateKeysStatus: () => ({ ...store.status(), vastRunning: false }),
      updatePrivateKey: body => {
        if (body.action === 'set') {
          const check = store.validate(body.key, String(body.value || '').trim());
          if (!check.ok) throw Object.assign(new Error(check.reason), { status: 400 });
          const next = store.set(check.key, String(body.value).trim());
          disarmedKey = check.key;
          return { ok: true, status: { ...next, vastRunning: false } };
        }
        const next = store.clear(body.key);
        return { ok: true, status: { ...next, vastRunning: false } };
      },
    },
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const ownerAuth = { authorization: `tma ${sign({ id: 7 })}` };
  const otherAuth = { authorization: `tma ${sign({ id: 8 })}` };

  // Unauthorized & wrong user blocked.
  assert.equal((await fetch(`${base}/api/private/keys`)).status, 401);
  assert.equal((await fetch(`${base}/api/private/keys`, { headers: otherAuth })).status, 401);
  assert.equal((await fetch(`${base}/api/private/keys`, { method: 'POST', headers: otherAuth, body: JSON.stringify({ key: 'VAST_API_KEY', action: 'set', value: FAKE_VAST_KEY }) })).status, 401);

  // Static secure form page serves with no-store & CSP.
  const htmlRes = await fetch(`${base}/keys.html`);
  assert.equal(htmlRes.status, 200);
  assert.match(htmlRes.headers.get('cache-control'), /no-store/);
  assert.match(await htmlRes.text(), /type="password"/);

  // GET status initially false.
  const initRes = await fetch(`${base}/api/private/keys`, { headers: ownerAuth });
  assert.equal(initRes.status, 200);
  assert.match(initRes.headers.get('cache-control'), /no-store/);
  assert.deepEqual(await initRes.json(), { readable: true, exists: false, vast: false, hf: false, vastRunning: false });

  // POST set dummy key -> saved with 0600, response has NO key value.
  const setRes = await fetch(`${base}/api/private/keys`, {
    method: 'POST',
    headers: { ...ownerAuth, 'content-type': 'application/json' },
    body: JSON.stringify({ key: 'VAST_API_KEY', action: 'set', value: FAKE_VAST_KEY }),
  });
  assert.equal(setRes.status, 200);
  const setText = await setRes.text();
  assert.ok(!setText.includes(FAKE_VAST_KEY));
  assert.equal(JSON.parse(setText).status.vast, true);
  assert.equal(disarmedKey, 'VAST_API_KEY');
  assert.equal(fs.statSync(envFile).mode & 0o777, 0o600);

  // Invalid format rejected with 400 and never echoes input.
  const badRes = await fetch(`${base}/api/private/keys`, {
    method: 'POST',
    headers: { ...ownerAuth, 'content-type': 'application/json' },
    body: JSON.stringify({ key: 'HF_TOKEN', action: 'set', value: 'bad token' }),
  });
  assert.equal(badRes.status, 400);
  assert.ok(!(await badRes.text()).includes('bad token'));

  // Clear key.
  const clrRes = await fetch(`${base}/api/private/keys`, {
    method: 'POST',
    headers: { ...ownerAuth, 'content-type': 'application/json' },
    body: JSON.stringify({ key: 'VAST_API_KEY', action: 'clear' }),
  });
  assert.equal(clrRes.status, 200);
  assert.equal((await clrRes.json()).status.vast, false);
});

// --- 4. Gateway recovery policy ---

test('gateway recoveryEntries wakes admin worker when secretInput is pending after restart', () => {
  const adminEntries = recoveryEntries({ secretInput: { chatId: 123, status: 'armed' } }, true);
  assert.deepEqual(adminEntries, [{ active: { chatId: 123 } }]);
  const guestEntries = recoveryEntries({ secretInput: { chatId: 123, status: 'armed' } }, false);
  assert.deepEqual(guestEntries, []);
});

// --- 5. End-to-end real bot.mjs process tests ---

async function spawnBot(t, { admin = false, home, dataDir, adminEnvFile, vastEnvFile, extraEnv = {} }) {
  const projects = path.join(home, 'projects');
  fs.mkdirSync(path.join(projects, 'demo'), { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const cli = path.join(home, 'cli.mjs');
  if (!fs.existsSync(cli)) {
    fs.writeFileSync(cli, `#!/usr/bin/env node
import fs from 'node:fs';
fs.appendFileSync(process.env.HOME + '/runs', process.argv.join(' ') + '\\n');
console.log(JSON.stringify({ event: 'init', conversation_id: 'c1' }));
console.log(JSON.stringify({ event: 'result', result: { response: 'agent answer', conversation_id: 'c1' } }));
`, { mode: 0o700 });
  }
  const env = {
    HOME: home,
    PATH: process.env.PATH,
    OWNER_ID: '123',
    AGY_BIN: cli,
    DEFAULT_AGENT: 'agy',
    PROJECTS_DIR: projects,
    AGY_WORKER_MODE: '1',
    VAST_ENV_FILE: vastEnvFile,
    ...(admin ? { AGY_ADMIN_MODE: '1', AGY_BOT_DATA_DIR: dataDir, AGY_ADMIN_ENV_FILE: adminEnvFile } : {}),
    ...extraEnv,
  };
  const child = spawn(process.execPath, [path.resolve('src/bot/bot.mjs')], {
    cwd: home,
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    env,
  });
  const requests = [];
  let stderr = '';
  let failDeleteOnce = false;
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.on('message', msg => {
    if (msg.type !== 'request') return;
    requests.push({ method: msg.method, payload: msg.payload });
    if (msg.method === 'deleteMessage' && failDeleteOnce) {
      failDeleteOnce = false;
      child.send({ type: 'response', id: msg.id, error: 'Bad Request: message cannot be deleted' });
      return;
    }
    child.send({ type: 'response', id: msg.id, result: { ok: true, result: { message_id: msg.id } } });
  });
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise(resolve => { child.once('exit', resolve); child.kill('SIGTERM'); });
    }
  };
  t.after(stop);
  const sendUpdate = update => child.send({ type: 'update', update });
  const waitFor = async (predicate, timeoutMs = 4000) => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const found = requests.find(predicate);
      if (found) return found;
      await delay(25);
    }
    throw new Error(`Timed out waiting for bot request. stderr=${stderr} requests=${JSON.stringify(requests)}`);
  };
  return { child, requests, sendUpdate, waitFor, stop, get stderr() { return stderr; }, setFailDeleteOnce: v => { failDeleteOnce = v; } };
}

test('e2e guest worker sees only voice in /settings, never the server keys', async (t) => {
  const home = tempDir(t, 'pb-keys-guest-');
  const dataDir = path.join(home, '.local/share/agy-bot');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'state.json'), JSON.stringify({ onboarding: { step: 'done' } }));
  const bot = await spawnBot(t, { admin: false, home, dataDir, vastEnvFile: path.join(home, 'vast.env') });

  bot.sendUpdate({ message: { message_id: 1, chat: { id: 123, type: 'private' }, from: { id: 123 }, text: '/settings' } });
  const reply = await bot.waitFor(r => r.method === 'sendMessage' && /Settings/.test(r.payload.text || ''));
  assert.deepEqual(reply.payload.reply_markup.inline_keyboard.flat().map(b => b.callback_data), ['settings:voice', 'menu']);
  assert.doesNotMatch(reply.payload.text, /Vast|Hugging/);
  for (const [i, data] of ['settings:keys', 'settings:keys:set:vast'].entries()) {
    bot.sendUpdate({ callback_query: { id: `guest${i}`, from: { id: 123 }, data, message: { message_id: 2, chat: { id: 123, type: 'private' } } } });
    await bot.waitFor(r => r.method === 'answerCallbackQuery' && r.payload.callback_query_id === `guest${i}` && /administrator only/i.test(r.payload.text || ''));
  }
  assert.equal(fs.existsSync(path.join(home, 'vast.env')), false);
});

test('e2e admin bot: Settings -> Keys saves dummy key, blocks agents/history/logs, protects timeout & restart', { skip: process.getuid?.() !== 0 }, async (t) => {
  const home = tempDir(t, 'pb-keys-admin-');
  const dataDir = path.join(home, 'data');
  const adminEnvFile = path.join(home, 'admin.env');
  const vastEnvFile = path.join(home, 'vast.env');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(adminEnvFile, 'BOT_TOKEN=123456:fake_bot_token_0123456789abcdef012345\nOWNER_ID=123\n', { mode: 0o600 });
  fs.writeFileSync(path.join(dataDir, 'state.json'), JSON.stringify({ currentProject: 'demo', currentAgent: 'agy', onboarding: { step: 'done' } }));

  const bot1 = await spawnBot(t, {
    admin: true, home, dataDir, adminEnvFile, vastEnvFile,
    extraEnv: { ORBIT_SECRET_TIMEOUT_MS: '250', ORBIT_SECRET_GUARD_MS: '5000' },
  });

  // 1. /settings -> Settings menu -> click settings:keys -> click settings:keys:set:vast
  bot1.sendUpdate({ message: { message_id: 10, chat: { id: 123, type: 'private' }, from: { id: 123 }, text: '/settings' } });
  const settingsMsg = await bot1.waitFor(r => r.method === 'sendMessage' && /Settings/i.test(r.payload.text || ''));
  assert.ok(settingsMsg.payload.reply_markup.inline_keyboard.flat().some(b => b.callback_data === 'settings:keys'));

  bot1.sendUpdate({ callback_query: { id: 'cb1', from: { id: 123 }, data: 'settings:keys:set:vast', message: { message_id: 11, chat: { id: 123, type: 'private' } } } });
  await bot1.waitFor(r => r.method === 'editMessageText' && /One-time input/i.test(r.payload.text || ''));

  // 2. Send dummy Vast key -> immediately deleted, saved to vastEnvFile (0600), NEVER hits agent/state/logs!
  bot1.sendUpdate({ message: { message_id: 12, chat: { id: 123, type: 'private' }, from: { id: 123 }, text: FAKE_VAST_KEY } });
  await bot1.waitFor(r => r.method === 'deleteMessage' && r.payload.message_id === 12);
  const savedReply = await bot1.waitFor(r => r.method === 'sendMessage' && /saved to protected storage/i.test(r.payload.text || ''));
  assert.ok(!savedReply.payload.text.includes(FAKE_VAST_KEY));
  assert.equal(fs.statSync(vastEnvFile).mode & 0o777, 0o600);
  assert.ok(fs.readFileSync(vastEnvFile, 'utf8').includes(`VAST_API_KEY=${FAKE_VAST_KEY}`));
  assert.equal(fs.existsSync(path.join(home, 'runs')), false, 'agent must NEVER run for secret input');
  assert.ok(!fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8').includes(FAKE_VAST_KEY));
  assert.ok(!bot1.stderr.includes(FAKE_VAST_KEY));

  // 2b. Delete failure warning: arm HF_TOKEN, fail deleteMessage -> warns loudly, does NOT save, NO agent run!
  bot1.setFailDeleteOnce(true);
  bot1.sendUpdate({ callback_query: { id: 'cb1b', from: { id: 123 }, data: 'settings:keys:set:hf', message: { message_id: 120, chat: { id: 123, type: 'private' } } } });
  await bot1.waitFor(r => r.method === 'editMessageText' && /Hugging Face token/i.test(r.payload.text || ''));
  bot1.sendUpdate({ message: { message_id: 121, chat: { id: 123, type: 'private' }, from: { id: 123 }, text: FAKE_HF_TOKEN } });
  await bot1.waitFor(r => r.method === 'deleteMessage' && r.payload.message_id === 121);
  const delWarn = await bot1.waitFor(r => r.method === 'sendMessage' && /Could not delete your message/i.test(r.payload.text || ''));
  assert.ok(!delWarn.payload.text.includes(FAKE_HF_TOKEN));
  assert.ok(!fs.readFileSync(vastEnvFile, 'utf8').includes(FAKE_HF_TOKEN));
  assert.equal(fs.existsSync(path.join(home, 'runs')), false);

  // 3. Timeout protection: arm HF_TOKEN, let 250ms expire, then send late dummy HF token -> deleted, NOT saved, NO agent run!
  bot1.sendUpdate({ callback_query: { id: 'cb2', from: { id: 123 }, data: 'settings:keys:set:hf', message: { message_id: 13, chat: { id: 123, type: 'private' } } } });
  await bot1.waitFor(r => r.method === 'sendMessage' && /timed out/i.test(r.payload.text || ''));
  bot1.sendUpdate({ message: { message_id: 14, chat: { id: 123, type: 'private' }, from: { id: 123 }, text: FAKE_HF_TOKEN } });
  await bot1.waitFor(r => r.method === 'deleteMessage' && r.payload.message_id === 14);
  await bot1.waitFor(r => r.method === 'sendMessage' && /already timed out/i.test(r.payload.text || ''));
  assert.ok(!fs.readFileSync(vastEnvFile, 'utf8').includes(FAKE_HF_TOKEN));
  assert.equal(fs.existsSync(path.join(home, 'runs')), false);

  // 4. Restart protection: arm HF_TOKEN, stop bot1 immediately, start bot2 -> post-restart quarantine blocks late key!
  const botLong = await spawnBot(t, { admin: true, home, dataDir, adminEnvFile, vastEnvFile });
  await bot1.stop();
  botLong.sendUpdate({ callback_query: { id: 'cb3', from: { id: 123 }, data: 'settings:keys:set:hf', message: { message_id: 15, chat: { id: 123, type: 'private' } } } });
  await botLong.waitFor(r => r.method === 'editMessageText' && /One-time input/i.test(r.payload.text || ''));
  await botLong.stop();

  const botAfterRestart = await spawnBot(t, { admin: true, home, dataDir, adminEnvFile, vastEnvFile });
  await botAfterRestart.waitFor(r => r.method === 'sendMessage' && /restarted while input/i.test(r.payload.text || ''));
  botAfterRestart.sendUpdate({ message: { message_id: 16, chat: { id: 123, type: 'private' }, from: { id: 123 }, text: FAKE_HF_TOKEN } });
  await botAfterRestart.waitFor(r => r.method === 'deleteMessage' && r.payload.message_id === 16);
  await botAfterRestart.waitFor(r => r.method === 'sendMessage' && /cancelled by a bot restart/i.test(r.payload.text || ''));
  assert.ok(!fs.readFileSync(vastEnvFile, 'utf8').includes(FAKE_HF_TOKEN));
  assert.equal(fs.existsSync(path.join(home, 'runs')), false);
  assert.ok(!botAfterRestart.stderr.includes(FAKE_HF_TOKEN));
});
