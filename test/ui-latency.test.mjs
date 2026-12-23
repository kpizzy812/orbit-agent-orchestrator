process.env.ORBIT_LANG = 'en';
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createLatencyMeter, runInteraction, currentInteraction, metricSink, INTERACTIVE_WINDOW_MS, summarize } from '../src/bot/ui-latency.mjs';
import { createScheduler } from '../src/bot/tg-scheduler.mjs';
import { worktreeList, branchName } from '../src/agents/git-workspaces.mjs';

const GROUP = -1001234567890;
const pump = async (ms, step = 50) => { for (let i = 0; i < ms / step; i++) { mock.timers.tick(step); for (let j = 0; j < 6; j++) await Promise.resolve(); } };

test('interaction context: open inside the window, closed after it and outside handlers', async () => {
  assert.equal(currentInteraction(), null);
  const at = Date.now();
  await runInteraction({ kind: 'callback', at }, async () => {
    await new Promise((r) => setImmediate(r));
    assert.equal(currentInteraction()?.kind, 'callback');
    assert.equal(currentInteraction(at + INTERACTIVE_WINDOW_MS + 1), null, 'a timer created by a handler must not stay interactive');
  });
  assert.equal(currentInteraction(), null);
});

test('meter: first completed call is the reply, ack is separate, slow ones are logged, summary per window', async () => {
  let clock = 1_000;
  const logs = [];
  const meter = createLatencyMeter({ log: (e) => logs.push(e), now: () => clock, everyMs: 0, slowMs: 1000, loopMonitor: false });
  await runInteraction({ kind: 'callback', at: 1_000 }, async () => {
    clock = 1_040; meter.completed('answerCallbackQuery', true);
    clock = 1_200; meter.completed('editMessageText', true);
    clock = 1_900; meter.completed('sendMessage', true); // not the first reply
  });
  await runInteraction({ kind: 'message', at: 2_000 }, async () => {
    clock = 2_100; meter.completed('getFile', true);        // fetching media is not visible
    clock = 3_600; meter.completed('sendChatAction', true);
  });
  meter.completed('sendMessage', true); // outside an interaction: ignored
  const entry = meter.flush();
  assert.deepEqual(entry.ack, { n: 1, p50: 40, p95: 40, max: 40 });
  assert.deepEqual(entry.reply, { n: 2, p50: 200, p95: 1600, max: 1600 });
  assert.equal(entry.slow, 1);
  assert.ok(logs.some((e) => e.event === 'ui.slow' && e.stage === 'reply' && e.ms === 1600 && e.method === 'sendChatAction'));
  assert.equal(meter.flush(), null, 'nothing to report in an empty window');
  assert.deepEqual(summarize([5, 1, 3]), { n: 3, p50: 3, p95: 5, max: 5 });
});

test('scheduler: the owner\'s high-priority call gets through while background calls fill the group budget', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
  try {
    const sch = createScheduler();
    const sent = [];
    const call = (label) => async () => { sent.push({ label, t: Date.now() }); return { ok: true }; };
    // 30 background messages (e.g. agents posting progress) arrive at once.
    const background = Array.from({ length: 30 }, (_, i) => sch.run('sendMessage', { chat_id: GROUP }, {}, call(`bg${i}`)));
    await pump(200);
    const bgSoon = sent.length;
    assert.ok(bgSoon <= 12, `background keeps the reserve free (sent ${bgSoon})`);
    const start = Date.now();
    await sch.run('editMessageText', { chat_id: GROUP, message_id: 1 }, { priority: 'high' }, call('owner'));
    assert.ok(Date.now() - start < 100, 'owner call goes at once');
    // Background calls re-check the budget after waiting: never more than the group cap in any minute.
    await pump(200_000, 500);
    await Promise.all(background);
    const maxPerMinute = Math.max(...sent.map((s) => sent.filter((x) => x.t >= s.t && x.t < s.t + 60_000).length));
    assert.ok(maxPerMinute <= 18, `per-minute cap respected (${maxPerMinute})`);
    // An owner's typing does not spend the message budget and is not dropped.
    const before = sent.length;
    await sch.run('sendChatAction', { chat_id: GROUP }, { priority: 'high' }, call('typing'));
    assert.equal(sent.length, before + 1);
  } finally { mock.timers.reset(); }
});

test('git helpers: branch from HEAD without git, worktree list cached until git changes it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-wt-'));
  try {
    const repo = path.join(dir, 'repo');
    const git = (...args) => execFileSync('git', ['-C', repo, ...args], { stdio: 'pipe', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' } });
    fs.mkdirSync(repo);
    execFileSync('git', ['init', '-q', '-b', 'main', repo]);
    git('commit', '-q', '--allow-empty', '-m', 'init');
    assert.equal(branchName(repo), 'main');
    assert.equal(worktreeList(repo).length, 1);
    const linked = path.join(dir, 'linked');
    git('worktree', 'add', '-q', '-b', 'feature/x', linked);
    const list = worktreeList(repo);
    assert.deepEqual(list.map((w) => w.branch).sort(), ['feature/x', 'main']);
    assert.equal(branchName(linked), 'feature/x');
    execFileSync('git', ['-C', linked, 'checkout', '-q', '--detach']);
    assert.match(branchName(linked), /^detached [0-9a-f]{7}$/);
    assert.equal(worktreeList(repo).find((w) => w.dir === fs.realpathSync(linked)).branch, '(detached)', 'checkout inside a worktree invalidates the cache');
    fs.rmSync(linked, { recursive: true, force: true });
    assert.equal(worktreeList(repo).length, 1, 'a folder removed by hand disappears from the list');
    const sub = path.join(repo, 'sub');
    fs.mkdirSync(sub);
    assert.equal(branchName(sub), 'main', 'a subfolder falls back to git');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('metrics reach the journal: sink writes JSON lines to stderr and bot.mjs wires both meters to it', () => {
  const lines = [];
  metricSink((line) => lines.push(line))({ event: 'ui.latency', n: 1 });
  assert.equal(lines.length, 1);
  assert.ok(lines[0].endsWith('\n'));
  assert.deepEqual(JSON.parse(lines[0]), { event: 'ui.latency', n: 1 });
  const src = fs.readFileSync(new URL('../src/bot/bot.mjs', import.meta.url), 'utf8');
  assert.match(src, /createScheduler\(\{ log: metricSink\(\) \}\)/);
  assert.match(src, /createLatencyMeter\(\{ log: metricSink\(\) \}\)/);
});
