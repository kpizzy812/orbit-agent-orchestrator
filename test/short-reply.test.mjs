import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { ASK_TIMEOUT_MS, SHORT_LIMITS, asksForLong, firstThought, missingFacts, plainChat, replyLimit, runOnce, shortenReply, spokenPart, visibleLength, withDetails } from '../src/bot/short-reply.mjs';
import { createCopyStore } from '../src/bot/reply-copy.mjs';

const filler = Array.from({ length: 12 }, (_, i) => `Point number ${i + 1} describes one more thing the team finished overnight.`).join(' ');
const LONG = `## Report\n\n**Done.** ${filler}\n\nThe payment webhook is broken since the update. It costs $420 a day.\nDetails: https://example.com/report\n\nShall I roll it back?`;
const SHORT = 'The night work is done. The payment webhook is broken, it costs $420 a day: https://example.com/report\n\nShall I roll it back?';

const leader = (extra = {}, prompt = 'How is it going?') => ({ prompt, orchestra: { leader: true, ...extra } });

test('the limit depends on the turn, and only the orchestrator chat is checked', () => {
  assert.equal(replyLimit(leader()), SHORT_LIMITS.talk);
  assert.equal(replyLimit(leader({ automatic: true, deliveryId: 'd' })), SHORT_LIMITS.report);
  for (const extra of [{ voice: true }, { shortcutId: 's' }, { meeting: true }, { callLane: true }, { backlogRun: true }, { ticket: {} }]) assert.equal(replyLimit(leader(extra)), null);
  assert.equal(replyLimit({ prompt: 'x', orchestra: { from: 'orchestrator' } }), null); // a worker in its own topic
  assert.equal(replyLimit({ prompt: 'x' }), null);
  assert.equal(replyLimit(leader({}, 'Give me the full list')), null);
  assert.equal(replyLimit(leader({}, 'ok'), 'tell me in detail'), null); // added while the turn ran
  // the words of a report do not lift the limit: they are not the owner's
  assert.equal(replyLimit(leader({ automatic: true }, 'Result: full list of files')), SHORT_LIMITS.report);
});

test('Russian: a list or details count only when they are asked for, not mentioned or refused', () => {
  const env = process.env.ORBIT_LANG;
  process.env.ORBIT_LANG = 'ru';
  try {
    // asked: tell in detail, make a list, write a post, spell it out, one by one, I will pass it on
    for (const words of ['\u0440\u0430\u0441\u0441\u043a\u0430\u0436\u0438 \u043f\u043e\u0434\u0440\u043e\u0431\u043d\u043e', '\u0441\u0434\u0435\u043b\u0430\u0439 \u0441\u043f\u0438\u0441\u043e\u043a \u0437\u0430\u0434\u0430\u0447', '\u0434\u0430\u0439 \u043c\u043d\u0435 \u0432\u0435\u0441\u044c \u0441\u043f\u0438\u0441\u043e\u043a', '\u043d\u0430\u043f\u0438\u0448\u0438 \u043f\u043e\u0441\u0442 \u0432 \u043a\u0430\u043d\u0430\u043b', '\u0434\u0430\u0432\u0430\u0439 \u043f\u043e\u0441\u0442', '\u0440\u0430\u0441\u043f\u0438\u0448\u0438, \u0447\u0442\u043e \u0433\u0434\u0435', '\u043f\u0435\u0440\u0435\u0447\u0438\u0441\u043b\u0438, \u0447\u0442\u043e \u0441\u043b\u043e\u043c\u0430\u043d\u043e', '\u043f\u043e\u043a\u0430\u0436\u0438 \u043f\u043e \u043f\u0443\u043d\u043a\u0442\u0430\u043c', '\u0430 \u043c\u043e\u0436\u043d\u043e \u043f\u043e\u043f\u043e\u0434\u0440\u043e\u0431\u043d\u0435\u0435?', '\u041f\u043e\u0434\u0440\u043e\u0431\u043d\u043e\u0441\u0442\u0438?', '\u043f\u043e\u0434\u0440\u043e\u0431\u043d\u043e \u043e\u0431\u044a\u044f\u0441\u043d\u0438, \u0447\u0442\u043e \u0441\u043b\u0443\u0447\u0438\u043b\u043e\u0441\u044c', '\u0441\u0432\u043e\u0434\u043a\u0443 \u044f \u043e\u0442\u043f\u0440\u0430\u0432\u043b\u044e \u0442\u0438\u043c\u043b\u0438\u0434\u0443', '\u0434\u0430\u0439 \u0441\u043f\u0438\u0441\u043e\u043a, \u043d\u0435 \u0441\u0442\u0435\u0441\u043d\u044f\u0439\u0441\u044f']) assert.equal(asksForLong(words), true, words);
    // not asked: drop the list, in the task list, did you do the posts, do not write as a list, stop, why a list
    for (const words of ['\u0443\u0431\u0435\u0440\u0438 \u044d\u0442\u043e\u0442 \u0441\u043f\u0438\u0441\u043e\u043a', '\u0432 \u0441\u043f\u0438\u0441\u043a\u0435 \u0437\u0430\u0434\u0430\u0447 \u0442\u0440\u0438 \u0441\u0442\u0440\u043e\u043a\u0438', '\u0432\u043d\u0438\u0437\u0443 \u0441\u043f\u0438\u0441\u043a\u0430 \u0435\u0441\u0442\u044c \u043a\u043d\u043e\u043f\u043a\u0430', '\u0430 \u043f\u043e\u0441\u0442\u044b \u0441\u0434\u0435\u043b\u0430\u043b?', '\u043f\u043e\u0441\u0442\u0430\u0432\u044c \u0437\u0430\u0434\u0430\u0447\u0443', '\u043d\u0435 \u043f\u0438\u0448\u0438 \u043c\u043d\u0435 \u0441\u043f\u0438\u0441\u043a\u043e\u043c', '\u0445\u0432\u0430\u0442\u0438\u0442 \u0440\u0430\u0441\u043f\u0438\u0441\u044b\u0432\u0430\u0442\u044c \u043f\u043e \u043f\u0443\u043d\u043a\u0442\u0430\u043c', '\u043f\u0438\u0448\u0438 \u043d\u0435 \u0442\u0430\u043a \u043f\u043e\u0434\u0440\u043e\u0431\u043d\u043e', '\u0437\u0430\u0447\u0435\u043c \u0442\u044b \u0434\u0430\u0451\u0448\u044c \u0441\u043f\u0438\u0441\u043e\u043a?', '\u0438\u043d\u0441\u0442\u0440\u0443\u043a\u0446\u0438\u0438 \u0438\u043c \u043f\u043e\u0442\u043e\u043c \u0434\u0430\u0434\u0438\u043c \u043f\u043e\u0434\u0440\u043e\u0431\u043d\u044b\u0435', '\u0432\u0441\u0442\u0430\u0432\u044c \u044d\u0442\u043e \u0446\u0435\u043b\u0438\u043a\u043e\u043c \u0438 \u043d\u0430\u0436\u043c\u0438 \u0432\u0432\u043e\u0434', '\u0431\u0435\u0437 \u043f\u043e\u0434\u0440\u043e\u0431\u043d\u043e\u0441\u0442\u0435\u0439, \u0434\u0430\u0439 \u0441\u0443\u0442\u044c']) assert.equal(asksForLong(words), false, words);
  } finally { if (env === undefined) delete process.env.ORBIT_LANG; else process.env.ORBIT_LANG = env; }
});

test('English: the same rule', () => {
  for (const words of ['Give me the full list', 'tell me in more detail', 'List the open tasks', 'write a post about it']) assert.equal(asksForLong(words), true, words);
  for (const words of ['remove the list', 'it is in the task list', "don't send me a list", 'why did you make a list?']) assert.equal(asksForLong(words), false, words);
});

test('report formatting is taken out, code stays', () => {
  assert.equal(plainChat('## Head\n**Bold:** text\n- one\n* two\n```\n- kept **as is**\n```'), 'Head\nBold: text\none\ntwo\n```\n- kept **as is**\n```');
});

test('the first thought ends at a sentence', () => {
  const head = firstThought(filler, 150);
  assert.ok(head.length <= 150 && head.endsWith('.'), head);
  const one = `${'word '.repeat(100)}end.`;
  assert.equal(firstThought(one, 100), one); // never cut in the middle
});

test('a long report is shortened by one repeated request, and the original stays folded', async () => {
  const asked = [];
  const out = await shortenReply(LONG, { limit: SHORT_LIMITS.report, ask: async (prompt) => { asked.push(prompt); return SHORT; } });
  assert.equal(asked.length, 1);
  assert.ok(asked[0].includes(LONG));
  assert.equal(out.outcome, 'rewritten');
  assert.equal(out.short, SHORT);
  assert.equal(out.text.length, 1);
  assert.ok(out.text[0].startsWith(`${SHORT}\n\n<details><summary>More</summary>`));
  assert.ok(out.text[0].includes('Point number 12'));
});

test('what the rewrite lost is put back: breakage, sum, link and the question', async () => {
  const out = await shortenReply(LONG, { limit: SHORT_LIMITS.report, ask: async () => 'The night work is all done now.' });
  for (const fact of ['broken', '$420', 'https://example.com/report', 'Shall I roll it back?']) assert.ok(out.short.includes(fact), fact);
  assert.deepEqual(missingFacts(LONG, out.short), []);
});

test('a breakage said in other words is not repeated', () => {
  const original = 'The payment webhook is broken since the update.';
  assert.deepEqual(missingFacts(original, 'Since the update the payment webhook does nothing.'), []);
  assert.deepEqual(missingFacts(original, 'The update went out.'), [original]);
});

test('a lost question comes back with what it is about', () => {
  assert.deepEqual(missingFacts('All sent. The winners list is not signed. Do you hold it back?', 'All sent.'), ['The winners list is not signed. Do you hold it back?']);
});

test('a failed, empty or longer rewrite keeps the whole reply, folded under the first thought, asking once', async () => {
  for (const ask of [null, async () => { throw new Error('limit'); }, async () => '', async () => `${LONG} ${filler}`]) {
    const out = await shortenReply(LONG, { limit: SHORT_LIMITS.report, ask });
    assert.equal(out.outcome, 'folded');
    assert.ok(out.short.startsWith('Report'), out.short);
    for (const fact of ['$420', 'https://example.com/report', 'Shall I roll it back?']) assert.ok(out.short.includes(fact), fact);
    assert.ok(out.text[0].includes('Point number 12'));
  }
  let calls = 0;
  const out = await shortenReply(LONG, { limit: 60, ask: async () => { calls++; return SHORT; } });
  assert.equal(calls, 1);
  assert.equal(out.outcome, 'rewritten-folded');
});

test('the rewrite gets 20 seconds; a slower one is killed and the text is folded', async () => {
  assert.equal(ASK_TIMEOUT_MS, 20_000);
  const slow = () => runOnce({ bin: process.execPath, args: ['-e', 'setTimeout(() => {}, 60000)'], env: process.env, cwd: os.tmpdir(), parseLine: () => {}, acc: { streamed: '', finalText: '' }, timeoutMs: 300 });
  const out = await shortenReply(LONG, { limit: SHORT_LIMITS.report, ask: slow });
  assert.equal(out.outcome, 'folded');
  assert.ok(out.text[0].includes('Point number 12'));
});

test('a short reply goes as it is', async () => {
  const out = await shortenReply('All good.', { limit: 300, ask: () => assert.fail('not asked') });
  assert.deepEqual([out.outcome, out.text], ['kept', 'All good.']);
});

test('"Listen" reads only the short part, about 20 seconds, keeping the question', () => {
  const spoken = spokenPart(`${filler}\n\nShall I roll it back? See https://example.com/a`);
  assert.ok(visibleLength(spoken) <= SHORT_LIMITS.spoken, spoken);
  assert.ok(spoken.includes('Shall I roll it back?') && !spoken.includes('http'));
  const store = createCopyStore({ listen: true });
  const [copy, listen] = store.withCopy(undefined, LONG, 'Only this.').inline_keyboard[0];
  assert.equal(store.get(copy.callback_data), LONG);
  assert.equal(store.get(listen.callback_data), 'Only this.');
});

test('a huge original is split into several folded parts', () => {
  const parts = withDetails('Head.', `${'line of text\n'.repeat(2000)}</details>`);
  assert.ok(parts.length > 1 && parts[0].startsWith('Head.'));
  assert.ok(parts.every((p) => p.length < 12_000 && p.match(/<\/details>/g).length === 1));
});

// The real bot with a fake CLI: the first run answers long, the forked one is the request to say it shorter.
const skip = process.platform === 'win32' && 'fake CLI needs a shebang';
async function turn(t, { answer, rewrite = SHORT, automatic = true, prompt = 'A worker finished', linger = 0, fail = false, restart = false }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-short-'));
  const dir = path.join(home, 'data'), done = path.join(home, 'done'), runs = path.join(home, 'runs'), cli = path.join(home, 'cli.mjs'), forks = path.join(home, 'forks');
  for (const p of [dir, path.join(home, 'projects', 'app')]) fs.mkdirSync(p, { recursive: true });
  fs.writeFileSync(cli, `#!/usr/bin/env node
import fs from 'node:fs';
const fork = process.argv.includes('--fork-session');
if (!fork) fs.appendFileSync(${JSON.stringify(runs)}, 'run\\n'); // stands for the tools of the turn
const say = (text) => {
  console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: fork ? 'fork' : 'lead' }));
  console.log(JSON.stringify({ type: 'assistant', session_id: fork ? 'fork' : 'lead', message: { content: [{ type: 'text', text }] } }));
};
const end = (text) => console.log(JSON.stringify({ type: 'result', is_error: false, result: text, session_id: fork ? 'fork' : 'lead' }));
if (fork) {
  fs.appendFileSync(${JSON.stringify(forks)}, JSON.stringify(process.argv) + '\\n');
  if (${fail}) process.exit(1);
  if (${restart}) await new Promise(r => setTimeout(r, 15000)); // the bot is restarted while this runs
  say(${JSON.stringify(rewrite)}); end(${JSON.stringify(rewrite)});
} else {
  process.stdin.on('data', () => {});
  await new Promise(r => { process.stdin.on('end', r); setTimeout(r, 300); });
  say(${JSON.stringify(answer)});
  await new Promise(r => setTimeout(r, ${linger}));
  end(${JSON.stringify(answer)});
  fs.writeFileSync(${JSON.stringify(done)}, 'done');
  process.exit(0);
}
`, { mode: 0o700 });
  fs.writeFileSync(path.join(home, 'admin.env'), '');
  const jobKey = 'topic:123:0';
  const orchestra = { generation: 'g1', mandate: 'g1', enabled: true, chatId: 123, threadId: 0, agent: 'claude', convId: null, peers: 'off', events: [], audit: [], approvals: [], meetings: [] };
  const task = { id: 5, jobKey, chatId: 123, threadId: 0, projectKey: '_root', agentId: 'claude', prompt, workdir: path.join(home, 'projects'),
    orchestra: { generation: 'g1', mandate: 'g1', leader: true, target: 'orchestrator', automatic, chatId: 123, threadId: 0, jobKey, projectKey: '_root', agentId: 'claude' } };
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ currentProject: 'app', currentAgent: 'claude', onboarding: { step: 'done' }, orchestra, jobs: { [jobKey]: { active: task, queued: [] } } }));
  const sent = []; let errors = '', child;
  const start = () => {
    child = spawn(process.execPath, [path.resolve('src/bot/bot.mjs')], { cwd: home, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      env: { HOME: home, PATH: process.env.PATH, OWNER_ID: '123', PROJECTS_DIR: path.join(home, 'projects'), CLAUDE_BIN: cli, DEFAULT_AGENT: 'claude', ORBIT_LANG: 'en',
        AGY_WORKER_MODE: '1', AGY_ADMIN_MODE: '1', AGY_BOT_DATA_DIR: dir, AGY_ADMIN_ENV_FILE: path.join(home, 'admin.env'), ORBIT_CLI_UPDATE: 'off', ORBIT_UPDATE_CHECK: 'off' } });
    child.stderr.on('data', c => { errors += c; });
    child.on('message', m => {
      if (m.type !== 'request') return;
      if (/^send(?!ChatAction)/.test(m.method)) sent.push(m.payload.rich_message?.markdown.replaceAll('\\$', '$') ?? m.payload.text ?? '');
      child.send({ type: 'response', id: m.id, result: { ok: true, result: { message_id: sent.length + 1 } } });
    });
  };
  const stop = async (signal) => { if (child.exitCode === null && child.signalCode === null) await new Promise(resolve => { child.once('exit', resolve); child.kill(signal); }); };
  t.after(async () => {
    await stop();
    fs.rmSync(home, { recursive: true, force: true });
  });
  const read = () => JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  const until = async (ready) => { for (const end = Date.now() + 40_000; !ready(); await delay(100)) assert.ok(Date.now() < end, `the turn did not run:\n${errors}`); };
  start();
  if (restart) {
    await until(() => fs.existsSync(forks));
    await stop('SIGKILL'); // a crash, the worst case: nothing is saved on the way out
    start();
    await until(() => sent.some(s => /Point/.test(s)) && !Object.keys(read().pendingReplies || {}).length);
  } else await until(() => fs.existsSync(done) && !read().jobs?.[jobKey]?.active);
  await delay(2500);
  return { sent: sent.filter(s => /night|Point|QUIET|All good/.test(s)), runs: fs.readFileSync(runs, 'utf8').trim().split('\n').length, state: read(),
    forks: fs.existsSync(forks) ? fs.readFileSync(forks, 'utf8').trim().split('\n').map(JSON.parse) : [] };
}
const visiblePart = (message) => message.split('<details>')[0];

test('bot: a long answer to a report is said shorter by a fork of the same session that cannot use tools', { skip }, async t => {
  const { sent, forks } = await turn(t, { answer: LONG });
  assert.equal(forks.length, 1);
  assert.equal(forks[0][forks[0].indexOf('--resume') + 1], 'lead');
  assert.match(forks[0][forks[0].indexOf('--settings') + 1], /"matcher":"\*".*exit 2/);
  assert.equal(sent.length, 1, sent.join('\n---\n'));
  assert.ok(visiblePart(sent[0]).startsWith(SHORT), sent[0]);
  assert.ok(!visiblePart(sent[0]).includes('Point number'));
});

test('bot: when the second run fails, the reply still arrives whole', { skip }, async t => {
  const { sent, forks } = await turn(t, { answer: LONG, fail: true });
  assert.equal(forks.length, 1);
  assert.equal(sent.length, 1);
  assert.ok(visiblePart(sent[0]).length < 700, visiblePart(sent[0]));
  assert.ok(sent[0].includes('Point number 12'));
});

test('bot: details the owner asked for are not cut', { skip }, async t => {
  const { sent, forks } = await turn(t, { answer: LONG, automatic: false, prompt: 'Tell me in detail' });
  assert.equal(forks.length, 0);
  assert.ok(sent.join('').includes('Point number 12') && !sent.join('').includes('<summary>More</summary>'), sent.join('\n'));
});

test('bot: [QUIET] stays silent and is not sent back', { skip }, async t => {
  const { sent, forks } = await turn(t, { answer: '[QUIET]' });
  assert.deepEqual([sent.filter(s => /QUIET/.test(s)), forks], [[], []]);
});

test('bot: a reply delivered while the run is still going is checked too', { skip }, async t => {
  const { sent, forks } = await turn(t, { answer: LONG, linger: 6000 });
  assert.equal(forks.length, 1);
  assert.ok(sent.length >= 1 && sent[0].includes(SHORT) && !visiblePart(sent[0]).includes('Point number'), sent.join('\n---\n'));
});

test('bot: a restart during the rewrite does not run the turn again, the saved reply is sent folded', { skip }, async t => {
  const { sent, runs, forks, state } = await turn(t, { answer: LONG, restart: true });
  assert.equal(runs, 1);
  assert.equal(forks.length, 1);
  assert.equal(sent.length, 1, sent.join('\n---\n'));
  assert.ok(visiblePart(sent[0]).length < 700 && sent[0].includes('<summary>More</summary>') && sent[0].includes('Point number 12'), sent[0]);
  assert.deepEqual([state.pendingReplies, state.jobs], [{}, {}]);
});
