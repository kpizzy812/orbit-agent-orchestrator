// A CLI's limit, sign-in failure or empty answer must never become a channel draft, and the next executor takes over.
process.env.ORBIT_LANG = 'en';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
const { createChannel } = await import('../src/channel/channel.mjs');
const { claudeTextRunner, codexTextRunner, agyTextRunner, createFallbackRunner, CliRunError } = await import('../src/channel/rewriter.mjs');
const { createChannelExecutors } = await import('../src/channel/executors.mjs');
const { cliTextFailure } = await import('../src/agents/cli-failure.mjs');
const { createClaudePool, parseSubscriptions } = await import('../src/agents/claude-pool.mjs');

const LIMIT = "You've hit your 5-hour limit \u00b7 resets 3:50pm (Europe/Berlin)";
const POST = '<p>Morpho raised $175M, the lender plans an open credit network.</p>';

// A fake CLI: writes the given JSON lines and exits with the code.
const cli = (lines, code = 0, stderr = '') => () => {
  const child = new EventEmitter();
  child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => {};
  child.stdin.resume();
  child.stdin.on('end', () => {
    child.stderr.end(stderr);
    child.stdout.end(lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n'), () => setImmediate(() => child.emit('close', code)));
  });
  return child;
};
const ok = (result) => ({ type: 'result', subtype: 'success', is_error: false, result });
// The shapes Claude Code really prints (recorded from 2.1.358), shortened.
const rejected = (resetsAt) => [
  { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt, rateLimitType: 'five_hour', unifiedWindows: { five_hour: { utilization: 1, resetsAt, status: 'rejected' } } } },
  { type: 'assistant', error: 'rate_limit', message: { model: '<synthetic>', content: [{ type: 'text', text: LIMIT }] } },
  { type: 'result', subtype: 'success', is_error: true, result: LIMIT },
];
const fails = async (runner, code) => assert.rejects(() => runner('p'), (e) => e instanceof CliRunError && e.code === code);

test('claude: only a successful result is an answer', async () => {
  const run = (lines, exit, stderr) => claudeTextRunner({ bin: 'claude', launch: cli(lines, exit, stderr) });
  const resetsAt = Math.floor(Date.now() / 1000) + 3600;
  await assert.rejects(() => run(rejected(resetsAt), 1)('p'), (e) => e.code === 'limit' && e.until === resetsAt * 1000);
  await fails(run(rejected(resetsAt), 0), 'limit'); // the error flag counts also with exit code 0
  await fails(run([{ type: 'assistant', error: 'authentication_failed', message: { content: [{ type: 'text', text: 'Not logged in \u00b7 Please run /login' }] } },
    { type: 'result', is_error: true, result: 'Not logged in \u00b7 Please run /login' }], 1), 'auth');
  await fails(run([{ type: 'result', is_error: true, result: 'something new and unforeseen' }], 1), 'error');
  await fails(run([ok('half of a post')], 1), 'error');
  await fails(run([ok('')], 0), 'empty');
  await fails(run(['plain output'], 0), 'error');
  await fails(run([ok(LIMIT)], 0), 'limit'); // a service line that claims success
  assert.equal(await run([ok('the post')], 0)('p'), 'the post');
});

test('codex and antigravity: a failed turn is not an answer', async () => {
  const message = { type: 'item.completed', item: { type: 'agent_message', text: 'the post' } };
  const codex = (lines, exit, stderr) => codexTextRunner({ bin: 'codex', model: 'm', launch: cli(lines, exit, stderr) });
  assert.equal(await codex([message, { type: 'turn.completed' }], 0)('p'), 'the post');
  await fails(codex([message, { type: 'turn.failed', error: { message: "You've hit your usage limit. Try again in 3 hours." } }], 1), 'limit');
  await fails(codex([], 1, 'Error: Not logged in. Run `codex login` or set CODEX_API_KEY.'), 'auth');
  await fails(codex([{ type: 'turn.completed' }], 0), 'empty');
  const agy = (result, exit) => agyTextRunner({ bin: 'agy', launch: cli([{ event: 'result', result }], exit) });
  assert.equal(await agy({ status: 'SUCCESS', response: 'the post' }, 0)('p'), 'the post');
  await fails(agy({ status: 'ERROR', response: '', error: 'authentication failed or timed out' }, 1), 'auth');
  await fails(agy({ status: 'ERROR', response: 'RESOURCE_EXHAUSTED: quota exceeded' }, 1), 'limit');
});

test('service messages are recognised, posts about limits are not', () => {
  for (const text of [LIMIT, "<p>You've hit your session limit \u00b7 resets 4pm (UTC)</p>".replace(/<\/?p>/g, ''), `Claude AI usage limit reached|${Math.floor(Date.now() / 1000)}`,
    'API Error: Request rejected (429) \u00b7 The usage limit has been reached', 'Invalid API key \u00b7 Please run /login',
    'Failed to authenticate. API Error: 401 OAuth access token is invalid']) assert.equal(cliTextFailure(text), true, text);
  for (const text of [POST, 'Aave raised the borrow limit, the usage limit of the pool is reached.', `API error handling: ${'a long story '.repeat(50)}`]) {
    assert.equal(cliTextFailure(text), false, text);
  }
});

test('the next executor answers; with none left the error names the nearest reset', async () => {
  const at = Date.now();
  const marked = [];
  const list = [
    { id: 'a', label: 'A', until: at + 9_000_000, run: async () => assert.fail('a known limit is not tried') },
    { id: 'b', label: 'B', until: 0, run: async () => { throw new CliRunError('limit', { until: at + 3_600_000 }); }, limited: (e) => marked.push(e.until) },
    { id: 'c', label: 'C', until: 0, run: async () => 'from C' },
  ];
  assert.equal(await createFallbackRunner({ executors: () => list })('p'), 'from C');
  assert.deepEqual(marked, [at + 3_600_000]);
  await assert.rejects(() => createFallbackRunner({ executors: () => list.slice(0, 2) })('p'),
    (e) => e.code === 'no_executor' && e.until === at + 3_600_000 && e.failures.length === 2);
});

test('executors: ordinary account, then other agents; the reserve only while switched on and only for the owner', async () => {
  const state = {};
  const { subs } = parseSubscriptions({ CLAUDE_SUBSCRIPTIONS: 'main,spare', CLAUDE_SUB_SPARE_OAUTH_TOKEN: 'x' });
  const pool = createClaudePool({ subs, reserve: 'spare', getState: () => state });
  const used = [];
  const launch = (bin, args, opts) => {
    used.push(`${bin}:${opts.env.ACCOUNT || ''}`);
    if (bin === 'claude') return cli(opts.env.ACCOUNT === 'spare' ? [ok('reserve')] : rejected(Math.floor(Date.now() / 1000) + 3600), opts.env.ACCOUNT === 'spare' ? 0 : 1)();
    return cli([{ type: 'item.completed', item: { type: 'agent_message', text: 'codex' } }, { type: 'turn.completed' }])();
  };
  const make = createChannelExecutors({ pool, state, launch, models: { claude: 'm', score: 's' }, binary: (id) => (id === 'agy' ? null : id),
    agentEnv: (_, id, sub) => ({ ACCOUNT: sub?.id }) });
  assert.equal(await make.run('p', { ownerAsked: true }), 'codex', 'the reserve is not switched on by the assistant');
  assert.deepEqual(used, ['claude:main', 'codex:']);
  assert.ok(pool.exhaustedUntil('main') > 0);
  assert.equal(pool.manual().tasks, undefined);
  pool.setManual({ tasks: true });
  used.length = 0;
  assert.equal(await make.score('p'), 'codex', 'background work never spends the reserve');
  assert.equal(await make.run('p', { ownerAsked: true }), 'reserve');
  assert.deepEqual(used, ['codex:', 'claude:spare']);
});

// ---- the channel itself -------------------------------------------------------------------------------------------
function harness(run) {
  const dir = mkdtempSync(join(tmpdir(), 'channel-limit-'));
  const sent = [], ops = [], rich = [], published = [];
  let n = 100;
  const channel = createChannel({
    dir, owner: 1, run, batchMs: 0, spacingMs: 0,
    userbot: { configured: true, call: async (tool, args) => { published.push({ tool, args }); return { url: 'https://t.me/c/1/2' }; } },
    tg: async (method, body) => { ops.push({ method, body }); return {}; },
    send: async (chatId, threadId, body, extra) => { sent.push({ body, extra }); return { message_id: n++ }; },
    sendRich: async (body) => { rich.push(body); return { message_id: n++ }; },
  });
  channel.state.target = { id: 5, hash: 'h', username: 'demo_channel', title: 'Demo' };
  const candidate = (over) => (channel.state.candidates.abc = { id: 'abc', key: 'own:abc', srcTitle: 'S', url: 'https://example.org/a', text: 'Morpho raised $175M at a $2B valuation, the round was led by Paradigm.',
    links: [], status: 'carded', at: Date.now(), updatedAt: Date.now(), primary: '', ...over });
  const press = async (data) => { const acks = []; await channel.callback({ data, message: { chat: { id: 1 }, message_id: 1 } }, async (m) => acks.push(m)); return acks; };
  const buttons = (m) => (m.extra?.reply_markup?.inline_keyboard || []).flat().map((b) => b.callback_data);
  return { channel, candidate, press, buttons, sent, ops, rich, published };
}

test('no free executor: no draft, a retry button without publish, and retry writes it', async () => {
  let free = false;
  const until = Date.now() + 3_600_000;
  const h = harness(async () => {
    if (!free) throw Object.assign(new Error('x'), { code: 'no_executor', until, failures: [{ label: 'Claude', code: 'limit', until }, { label: 'Codex', code: 'auth' }] });
    return POST;
  });
  const c = h.candidate();
  await h.press('ch:tr:abc');
  assert.equal(c.draft, undefined);
  assert.equal(c.status, 'carded');
  assert.equal(h.rich.length, 0);
  const note = h.sent.at(-1);
  assert.match(note.body, /nearest reset/);
  assert.match(note.body, /Codex: sign-in failed/);
  assert.deepEqual(h.buttons(note), ['ch:retry:abc']);
  free = true;
  await h.press('ch:retry:abc');
  assert.equal(c.status, 'draft');
  assert.match(c.draft.body, /Morpho/);
});

test('a runner that hands the limit line over still makes no draft, edit or variant', async () => {
  let reply = LIMIT;
  const h = harness(async () => reply);
  const c = h.candidate();
  await h.press('ch:tr:abc');
  assert.equal(c.draft, undefined);
  reply = POST;
  await h.press('ch:tr:abc');
  const good = c.draft.body;
  reply = LIMIT;
  await h.press('ch:alt:abc');
  assert.equal(c.draft.body, good);
  assert.equal(c.status, 'draft');
});

for (const act of ['ch:pub:abc', 'ch:sch:abc:2']) {
  test(`an old draft with a service message does not reach the channel (${act})`, async () => {
    const h = harness(async () => POST);
    const c = h.candidate({ status: 'draft', draft: { body: LIMIT, n: 1, history: [] }, draftMsg: { chatId: 1, threadId: 0, messageId: 7 } });
    await h.press(act);
    assert.equal(h.published.length, 0);
    assert.equal(h.rich.length, 0);
    assert.equal(c.draft, undefined);
    assert.equal(c.status, 'carded');
    assert.ok(c.text.startsWith('Morpho'), 'the source post is kept');
    assert.deepEqual(h.ops[0].body.reply_markup.inline_keyboard.flat().map((b) => b.callback_data), ['ch:retry:abc']);
  });
}

test('a preview whose draft left the store closes on Publish instead of keeping its buttons', async () => {
  const h = harness(async () => POST);
  for (const act of ['ch:pub:gone', 'ch:sch:gone:2']) {
    h.ops.length = 0; h.sent.length = 0;
    await h.press(act);
    assert.equal(h.published.length + h.rich.length, 0);
    assert.deepEqual(h.ops[0].body.reply_markup.inline_keyboard, []);
    assert.match(h.sent[0].body, /nothing was published/);
  }
});

test('a published record stays as it is; a scheduled one is reported once', async () => {
  const h = harness(async () => POST);
  const c = h.candidate({ status: 'published', draft: { body: LIMIT, n: 1, history: [] } });
  await h.channel.tick();
  assert.equal(c.status, 'published');
  assert.equal(h.sent.length, 0);
  c.status = 'scheduled';
  await h.channel.tick();
  await h.channel.tick();
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0].body, /scheduled messages/);
});

test('old broken drafts are cleared by the tick, also while paused, and hidden in the Mini App', async () => {
  const h = harness(async () => POST);
  const c = h.candidate({ status: 'draft', draft: { body: LIMIT, n: 1, history: [] } });
  assert.equal(h.channel.feedItem('abc').draft, null);
  assert.ok(!h.channel.feedItem('abc').actions.includes('pub'));
  h.channel.state.enabled = false;
  await h.channel.tick();
  assert.equal(c.draft, undefined);
});

test('a CLI service message is refused as a post, a chat title and a transcript', async () => {
  const { validatePost } = await import('../src/bot/telegram-post.mjs');
  assert.throws(() => validatePost(`<p>${LIMIT}</p>`), /service message/);
  validatePost(POST);
  const { createAutoTitler } = await import('../src/miniapp/auto-title.mjs');
  const titles = [];
  const titler = createAutoTitler({ store: {}, run: async () => LIMIT, apply: (id, title) => titles.push(title) });
  titler.note('c', 'Fix the microphone bug in voice mode', 'm1');
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(titles.filter((x) => /limit/i.test(x)), []);
  // The fallback transcriber lives in bot.mjs: run it with a CLI that printed the limit and failed.
  const src = (await import('node:fs')).readFileSync(new URL('../src/bot/bot.mjs', import.meta.url), 'utf8');
  const code = src.slice(src.indexOf('async function transcribeAudioViaFallback'), src.indexOf('async function recognizeTelegramAudio'));
  const speaks = (text, exit) => () => { // the transcriber gets no stdin
    const child = new EventEmitter(); child.stdout = new PassThrough(); child.kill = () => {};
    child.stdout.on('end', () => setImmediate(() => child.emit('close', exit)));
    setImmediate(() => child.stdout.end(`${text}\n`));
    return child;
  };
  const heard = (text, exit) => Function('registry', 'spawn', 't', 'TMP_DIR', 'agentEnv', 'cliTextFailure', `${code}\nreturn transcribeAudioViaFallback;`)(
    { list: () => [{ supportsAudio: true, resolvedBin: 'x', buildArgs: () => [], parseLine: (line, acc) => { acc.finalText = line; } }] },
    speaks(text, exit), (x) => x, '/tmp', () => ({}), cliTextFailure)('/tmp/a.ogg');
  assert.equal(await heard(LIMIT, 1), null);
  assert.equal(await heard(LIMIT, 0), null);
  assert.equal(await heard('some words', 1), null);
  assert.equal(await heard('turn on the light', 0), 'turn on the light');
});
