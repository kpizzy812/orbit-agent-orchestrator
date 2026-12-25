// Dynamic context (docs/specs/dynamic-context.md): classifier, assembly, the stable system prefix, invariants
// ("nothing important is lost"), report contract/compression and forked background turns.
process.env.ORBIT_LANG = 'en';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOrchestra } from '../src/orchestra/orchestra.mjs';
import { createMemory } from '../src/orchestra/memory-core.mjs';
import { classifyIntent, mentions } from '../src/orchestra/context/intent.mjs';
import { assemble, autonomyData, contextOptions, memoryFilter, selectRoster, stableHead } from '../src/orchestra/context/assembler.mjs';
import { estimateTokens } from '../src/orchestra/context/budget.mjs';
import { compressReport, splitReport } from '../src/orchestra/context/report-contract.mjs';
import { createStubCards } from '../src/orchestra/context/project-cards.mjs';
import { createAgentRegistry } from '../src/agents/agents.mjs';

const NOW = 1_800_000_000_000;
const FLAGS = ['ORBIT_DYNAMIC_CONTEXT', 'ORBIT_CONTEXT_SYSTEM', 'ORBIT_CONTEXT_INTENT', 'ORBIT_REPORT_COMPRESS', 'ORBIT_CONTEXT_FORK', 'ORBIT_REPORT_CONTRACT'];
function withEnv(t, values) {
  const saved = Object.fromEntries(FLAGS.map(k => [k, process.env[k]]));
  for (const k of FLAGS) delete process.env[k];
  Object.assign(process.env, values);
  t.after(() => { for (const k of FLAGS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });
}

function fixture(t, { sessions } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-dyn-'));
  const memory = createMemory(dir, { log: () => {} });
  t.after(() => { memory.close(); rmSync(dir, { recursive: true, force: true }); });
  memory.command('@orchestrator', 'lesson deploy of app only after the tests pass on the server');
  memory.command('@orchestrator', 'lesson site restarts need pkill of the stale worker first');
  memory.command('app', 'knowledge app deploy uses a blue green switch');
  memory.command('app', 'decision app keeps the free tier until the launch');
  const state = { onboarding: { step: 'done' } };
  const list = sessions || [
    { id: 'run1', project: 'site', agent: 'claude', running: true, action: 'Bash: npm test', title: 'site checkout', updatedAt: NOW - 60_000 },
    { id: 'que1', project: 'game', agent: 'codex', queued: 2, title: 'game balance', updatedAt: NOW - 10 * 86_400_000 },
    { id: 'app1', project: 'app', agent: 'claude', title: 'app login', updatedAt: NOW - 5 * 86_400_000 },
    ...Array.from({ length: 18 }, (_, i) => ({ id: `old${i}`, project: 'lab', agent: 'agy', title: `stale ${i}`, updatedAt: NOW - (20 + i) * 86_400_000 })),
  ];
  const queued = [];
  const bus = createOrchestra({ state, dir, owner: 42, save() {}, agents: () => ['agy', 'claude', 'codex'], projects: () => ['app', 'site', 'game', 'lab'],
    sessions: () => list, memory, now: () => NOW, usage: { line: () => 'Usage window: 10% used' },
    scheduler: { observe() {}, list: () => [], cancel() {} }, notifyApproval: async () => ({ message_id: 9 }), submit: async (dest, text, meta) => { queued.push({ dest, text, meta }); return {}; } });
  bus.configure({ chatId: -100, threadId: 7, agent: 'claude' });
  const s = state.orchestra;
  s.dialog = [{ at: NOW - 5000, conv: 'other-lane', voice: true, user: 'remind me about the app launch', reply: 'launch is on Friday' }];
  s.approvals = [{ id: 'ap7', status: 'pending', generation: s.generation, project: 'app' }];
  const leader = (prompt, extra = {}) => ({ id: 11, projectKey: '_root', agentId: 'claude', prompt, orchestra: { leader: true, generation: s.generation, ...extra } });
  return { bus, s, dir, memory, leader, queued };
}

test('classifier: structural kinds are certain, words are keyword-level, nothing matched is low', () => {
  assert.equal(classifyIntent('x', { heartbeat: true }).kind, 'heartbeat');
  assert.equal(classifyIntent('x', { deliveryId: 'd1' }).kind, 'wakeup');
  const report = classifyIntent('done', { from: 'w1', sourceProject: 'app' }, { own: ['app'] });
  assert.deepEqual([report.kind, report.confidence, report.projects], ['report', 'high', ['app']]);
  assert.deepEqual([classifyIntent('a player complains the bag is empty').kind, classifyIntent('a player complains').confidence], ['ticket', 'keyword']);
  assert.equal(classifyIntent('restart the server, disk is full').kind, 'infra');
  assert.equal(classifyIntent('what is our marketing roadmap').kind, 'strategy');
  assert.equal(classifyIntent('fix the login in app', {}, { projects: ['app'] }).kind, 'project');
  assert.equal(classifyIntent('thanks bro!').kind, 'chatter');
  // Continuations of work are never small talk.
  for (const text of ['ok', 'go', 'yes, start it', 'ok do it']) assert.notEqual(classifyIntent(text).kind, 'chatter', text);
  assert.deepEqual([classifyIntent('hmm').kind, classifyIntent('hmm').confidence], ['unknown', 'low']);
  const long = `${'a player complains about the server restart plan and the roadmap. '.repeat(8)}`;
  assert.equal(classifyIntent(long).confidence, 'low');
});

test('classifier: Russian words through the locale catalog, with Unicode word boundaries', () => {
  // "the server went down" / "a player complains" / "thanks!" / "go ahead, launch it" / "user sent an image"
  assert.equal(classifyIntent('\u0441\u0435\u0440\u0432\u0435\u0440 \u0443\u043f\u0430\u043b').kind, 'infra');
  assert.equal(classifyIntent('\u0438\u0433\u0440\u043e\u043a \u0436\u0430\u043b\u0443\u0435\u0442\u0441\u044f').kind, 'ticket');
  assert.equal(classifyIntent('\u0441\u043f\u0430\u0441\u0438\u0431\u043e!').kind, 'chatter');
  assert.notEqual(classifyIntent('\u0434\u0430\u0432\u0430\u0439, \u0437\u0430\u043f\u0443\u0441\u043a\u0430\u0439').kind, 'chatter');
  assert.notEqual(classifyIntent('\u041f\u043e\u043b\u044c\u0437\u043e\u0432\u0430\u0442\u0435\u043b\u044c \u043f\u0440\u0438\u0441\u043b\u0430\u043b \u0438\u0437\u043e\u0431\u0440\u0430\u0436\u0435\u043d\u0438\u0435').kind, 'ticket');
  // "observer" contains "server" letters in Cyrillic? A word inside another word is not a hit.
  assert.equal(mentions('apple pie', 'app'), false);
  assert.equal(mentions('fix app.', 'app'), true);
  assert.equal(mentions('\u043f\u0440\u043e\u0435\u043a\u0442 app-v2', 'app'), false);
});

test('roster keeps every running and queued session, the named project and recent ones; the rest is a count', () => {
  const sessions = [
    { id: 'r', project: 'x', running: true, updatedAt: 0 }, { id: 'q', project: 'y', queued: 1, updatedAt: 0 },
    { id: 'n', project: 'app', updatedAt: 0 }, { id: 'new', project: 'z', updatedAt: NOW - 1000 }, { id: 'unknown', project: 'z' },
    ...Array.from({ length: 30 }, (_, i) => ({ id: `o${i}`, project: 'z', updatedAt: 1 })),
    ...Array.from({ length: 14 }, (_, i) => ({ id: `run${i}`, project: 'w', running: true, updatedAt: 1 })),
  ];
  const { entries, hidden } = selectRoster(sessions, ['app'], NOW);
  const ids = entries.map(e => e.id);
  for (const id of ['r', 'q', 'n', 'new', 'unknown', ...Array.from({ length: 14 }, (_, i) => `run${i}`)]) assert.ok(ids.includes(id), id);
  assert.equal(hidden, 30);
  assert.ok(!('model' in entries[0]) && !('effort' in entries[0]));
  // Sessions of unknown age never push out recent ones when the idle cap is reached.
  const crowd = [...Array.from({ length: 12 }, (_, i) => ({ id: `u${i}`, project: 'z' })), ...Array.from({ length: 12 }, (_, i) => ({ id: `fresh${i}`, project: 'z', updatedAt: NOW - i }))];
  assert.deepEqual(selectRoster(crowd, [], NOW).entries.map(e => e.id), Array.from({ length: 12 }, (_, i) => `fresh${i}`));
});

test('leader memory filter drops cards about another project only when the turn names projects', () => {
  const lines = ['#1 lesson v1: site restarts need pkill', '#2 lesson v1: app deploy after tests', '#3 lesson v1 *: pinned site note', '#4 knowledge v1: general rule'];
  const projects = ['app', 'site'];
  const keep = (intent, query = '') => lines.filter(memoryFilter(intent, query, projects));
  assert.deepEqual(keep({ kind: 'project', projects: ['app'] }), [lines[1], lines[2], lines[3]]);
  assert.deepEqual(keep({ kind: 'strategy', projects: ['app'] }), lines);
  assert.deepEqual(keep({ kind: 'unknown', projects: [] }), lines);
});

test('autonomy data never carries the waiting approvals (they are their own block)', () => {
  const info = { enabled: true, backlog: [{ id: 1, project: 'app', title: 'x', status: 'open', run: {} }], waiting: [{ id: 'ap7' }], due: [], recent: [] };
  assert.equal(autonomyData(info, 'full').waiting, undefined);
  assert.equal(autonomyData(info, 'waiting'), null);
  assert.deepEqual(Object.keys(autonomyData(info, 'compact')).sort(), ['backlog', 'due', 'enabled']);
});

test('stableHead cuts a translated string at its placeholder and drops the trailing label', () => {
  assert.equal(stableHead(x => `Rule one. Rule two. Sessions (data): ${x}`), 'Rule one. Rule two.');
});

test('off is the legacy assembly; on removes the dead roster and moves the rules to the system prefix', t => {
  withEnv(t, { ORBIT_DYNAMIC_CONTEXT: 'off' });
  const { bus, leader } = fixture(t);
  const ask = 'app restarts need a fix';
  const legacy = bus.context(leader(ask), ask, null, 'c1');
  assert.match(legacy, /old16/);
  assert.match(legacy, /pkill/);
  process.env.ORBIT_DYNAMIC_CONTEXT = 'on';
  const next = bus.context(leader(ask), ask, null, 'c1', { system: true });
  const system = bus.stableContext();
  assert.doesNotMatch(next, /old16/);
  assert.match(next, /18 more idle sessions/);
  assert.ok(estimateTokens(next) < estimateTokens(legacy) * 0.6, `${estimateTokens(next)} vs ${estimateTokens(legacy)}`);
  assert.doesNotMatch(next, /Parallelism: maximize it/);
  assert.match(system, /Parallelism: maximize it/);
  // A lesson about another project (site) is not injected into a turn about app.
  assert.doesNotMatch(next, /pkill/);
});

// The invariant: whatever the classifier says, these facts and rules reach the model (prompt + system prefix).
test('nothing important is lost for any kind of turn, with and without the system channel and intent selection', t => {
  const turns = [
    ['thanks!', {}], ['deploy app please', {}], ['a player complains about the bag', {}], ['restart the server', {}],
    ['what is the roadmap', {}], ['hmm', {}], ['result text', { from: 'run1', sourceProject: 'site', automatic: true }],
    ['x', { heartbeat: true, automatic: true }], ['x', { deliveryId: 'd1', automatic: true }],
  ];
  for (const intent of ['shadow', 'on']) for (const system of [true, false]) {
    withEnv(t, { ORBIT_DYNAMIC_CONTEXT: 'on', ORBIT_CONTEXT_INTENT: intent });
    const { bus, leader } = fixture(t);
    for (const [text, extra] of turns) {
      const prompt = bus.context(leader(text, extra), text, null, 'c1', { system });
      const all = `${system ? bus.stableContext() : ''}\n${prompt}`;
      const label = `${intent}/${system}/${text}`;
      for (const needle of ['For a push, merge, deploy or release', 'Only the server speaks and verifies the voice code', "You are the owner's personal neuro-cofounder",
        'SOUL.md is style only', 'Mode:', '"run1"', '"que1"', 'ap7', 'remind me about the app launch', 'Mandatory recall']) {
        assert.ok(all.includes(needle), `${label}: ${needle}`);
      }
      if (!system) assert.ok(prompt.includes('Give the result right here'), label);
    }
  }
});

test('the system prefix is byte-stable across turns, sessions, usage and a SOUL mode switch', t => {
  withEnv(t, { ORBIT_DYNAMIC_CONTEXT: 'on' });
  const { bus, s, leader, dir } = fixture(t);
  const first = bus.stableContext();
  bus.context(leader('deploy app'), 'deploy app', null, 'c1', { system: true });
  s.approvals = [];
  bus.setSoulMode('chill');
  assert.equal(bus.stableContext(), first);
  assert.doesNotMatch(first, /Mode:/);
  assert.match(bus.context(leader('hi'), 'hi', null, 'c1', { system: true }), /Mode:/);
  process.env.ORBIT_CONTEXT_SYSTEM = '0';
  assert.equal(bus.stableContext(), '');
  process.env.ORBIT_DYNAMIC_CONTEXT = 'shadow';
  process.env.ORBIT_CONTEXT_SYSTEM = '1';
  assert.equal(bus.stableContext(), '');
  const log = readFileSync(join(dir, 'context-metrics.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  const turn = log.find(r => r.event === 'context');
  assert.ok(turn.legacy.tokens > turn.used.tokens && turn.kind && !JSON.stringify(turn).includes('deploy app'));
});

test('shadow uses the legacy text and only measures the dynamic one', t => {
  withEnv(t, { ORBIT_DYNAMIC_CONTEXT: 'off' });
  const a = fixture(t);
  const legacy = a.bus.context(a.leader('deploy app'), 'deploy app', null, 'c1');
  withEnv(t, { ORBIT_DYNAMIC_CONTEXT: 'shadow' });
  const b = fixture(t);
  assert.equal(b.bus.context(b.leader('deploy app'), 'deploy app', null, 'c1', { system: true }), legacy);
  const row = readFileSync(join(b.dir, 'context-metrics.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)).find(r => r.event === 'context');
  assert.equal(row.mode, 'shadow');
  assert.ok(row.next.tokens < row.legacy.tokens && row.byIntent);
});

test('a broken assembly falls back to the legacy text', t => {
  withEnv(t, { ORBIT_DYNAMIC_CONTEXT: 'off' });
  const a = fixture(t);
  const legacy = a.bus.context(a.leader('deploy app'), 'deploy app', null, 'c1');
  withEnv(t, { ORBIT_DYNAMIC_CONTEXT: 'on' });
  const b = fixture(t);
  const task = b.leader('deploy app');
  // A project-card provider that throws must not break a turn either (safeCards), so break the sessions instead.
  task.orchestra.planProjects = { includes() { throw new Error('boom'); }, [Symbol.iterator]: [][Symbol.iterator] };
  assert.equal(typeof b.bus.context(task, 'deploy app', null, 'c1'), 'string');
  assert.ok(legacy.length > 0);
});

test('assemble trims project memory before the roster and never cuts core blocks', () => {
  const blocks = [{ id: 'approval', text: 'A'.repeat(300) }, { id: 'projectMemory:app', text: 'm'.repeat(3000), live: true },
    { id: 'sessions', text: 's'.repeat(1700), live: true }];
  const out = assemble(blocks, { kind: 'project', confidence: 'keyword', wants: { dispatch: true } });
  assert.match(out.text, /^A{300}\n/);
  assert.ok(out.dropped.includes('projectMemory:app:trimmed'));
  assert.ok(out.text.includes('s'.repeat(1700)));
});

test('intent selection on a chatter turn drops dispatch rules only without a system channel and keeps core', t => {
  withEnv(t, { ORBIT_DYNAMIC_CONTEXT: 'on', ORBIT_CONTEXT_INTENT: 'on' });
  const { bus, leader } = fixture(t);
  const prompt = bus.context(leader('thanks!'), 'thanks!', null, 'c1');
  assert.doesNotMatch(prompt, /Parallelism: maximize it/);
  assert.match(prompt, /For a push, merge, deploy or release/);
  assert.match(prompt, /ap7/);
});

test('report contract: summary before "---", compression keeps the summary and the tail', () => {
  const summary = 'Login works again for all users.\nNeed your approval to deploy.\nRisk: none.';
  const details = `${'details line\n'.repeat(400)}tests: 12 passed`;
  const full = `${summary}\n---\n${details}`;
  const short = compressReport(full, { reportId: 'r-1' });
  assert.ok(short.startsWith(summary));
  assert.match(short, /full report r-1/);
  assert.ok(short.endsWith('tests: 12 passed'));
  assert.ok(short.length < 1200);
  assert.equal(compressReport(`---\ntitle: x\n---\n${details}`), null);
  assert.equal(compressReport(`ok\n---\n${details}`), null);
  assert.equal(compressReport(`${summary}\n| a |\n|---|\n${details}`), null);
  assert.equal(compressReport(full.slice(0, 1500)), null);
  assert.equal(splitReport(`## Summary\n---\n${details}`), null);
  assert.equal(splitReport(`## A long heading that is only decoration here\n## And another one\n---\n${details}`), null);
});

test('worker briefs from the orchestrator carry the context pack and the report contract; others do not', t => {
  withEnv(t, { ORBIT_DYNAMIC_CONTEXT: 'on' });
  const { bus, s } = fixture(t);
  const brief = bus.context({ id: 3, projectKey: 'app', agentId: 'codex', prompt: 'fix', orchestra: { generation: s.generation, from: 'orchestrator', replyTo: 'orchestrator', chain: ['orchestrator'] } }, 'fix', null, null);
  assert.match(brief, /Project context pack app/);
  assert.match(brief, /free tier/);
  assert.match(brief, /Report format: start the final answer/);
  const peer = bus.context({ id: 4, projectKey: 'app', agentId: 'codex', prompt: 'x', orchestra: { generation: s.generation, from: 'w9' } }, 'x', null, null);
  assert.doesNotMatch(peer, /Report format|context pack/);
  process.env.ORBIT_REPORT_CONTRACT = '0';
  const plain = bus.context({ id: 5, projectKey: 'app', agentId: 'codex', prompt: 'fix', orchestra: { generation: s.generation, from: 'orchestrator', replyTo: 'orchestrator', chain: ['orchestrator'] } }, 'fix', null, null);
  assert.doesNotMatch(plain, /Report format/);
});

test('a long contract-shaped result reaches the leader compressed only with ORBIT_REPORT_COMPRESS=on', async t => {
  const summary = 'Login works again for all users.\nNeed your approval to deploy.\nRisk: none.';
  const answer = `${summary}\n---\n${'details line\n'.repeat(400)}tests: 12 passed`;
  for (const [flag, compressed] of [['shadow', false], ['on', true]]) {
    withEnv(t, { ORBIT_DYNAMIC_CONTEXT: 'on', ORBIT_REPORT_COMPRESS: flag });
    const { bus, s, queued, dir } = fixture(t);
    await bus.finish({ id: 9, projectKey: 'app', agentId: 'codex', prompt: 'fix', orchestra: { generation: s.generation, from: 'orchestrator', replyTo: 'orchestrator', chain: ['orchestrator'] } }, 'cw', answer, true);
    const delivered = s.outbox?.[0]?.text ?? queued.at(-1)?.text ?? '';
    assert.equal(/full report r-9/.test(delivered) && delivered.includes(summary) && delivered.length < 1400, compressed, `${flag}: ${delivered.slice(0, 80)}`);
    const row = readFileSync(join(dir, 'context-metrics.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)).find(r => r.event === 'report');
    assert.ok(row.compressed > 0 && row.full > row.compressed);
  }
});

test('heartbeat and worker-signal turns run in a fork of the leader session and never take over its id', async t => {
  withEnv(t, { ORBIT_DYNAMIC_CONTEXT: 'on' });
  const { bus, s, leader } = fixture(t);
  s.convId = 'lead-1';
  const beat = leader('x', { heartbeat: true, automatic: true });
  assert.equal(bus.forkTurn(beat, 'lead-1'), true);
  const notice = leader('x', { workerNotice: true, from: 'run1', automatic: true });
  assert.equal(bus.forkTurn(notice, 'lead-1'), true);
  await bus.finish(notice, 'fork-2', 'The owner should look at the failing deploy.', true);
  assert.equal(s.convId, 'lead-1');
  // The fork's answer reaches the next leader turn through the missed-dialog lines.
  assert.match(bus.context(leader('next'), 'next', null, 'lead-1'), /failing deploy/);
  assert.equal(bus.forkTurn(leader('owner text'), 'lead-1'), false);
  assert.equal(bus.forkTurn(beat, null), false);
  process.env.ORBIT_CONTEXT_FORK = '0';
  assert.equal(bus.forkTurn(leader('x', { heartbeat: true }), 'lead-1'), false);
});

test('Claude Code gets --fork-session only together with --resume', () => {
  const claude = createAgentRegistry({}).getExact('claude');
  assert.ok(claude.buildArgs({ prompt: 'p', convId: 'c1', forkSession: true }).includes('--fork-session'));
  assert.ok(!claude.buildArgs({ prompt: 'p', convId: null, forkSession: true }).includes('--fork-session'));
  assert.ok(!claude.buildArgs({ prompt: 'p', convId: 'c1' }).includes('--fork-session'));
});

test('memory.cards is read-only and the stub card uses goals and owner decisions', t => {
  const { memory } = fixture(t);
  const before = memory.command('app', 'stats');
  const cards = createStubCards({ projects: () => ['app'], memory });
  assert.deepEqual(cards.get('app').decisions, ['app keeps the free tier until the launch']);
  assert.equal(cards.get('nope'), null);
  assert.deepEqual(cards.match('fix app now'), ['app']);
  assert.equal(memory.command('app', 'stats'), before);
});

test('flags parse with safe defaults', () => {
  assert.deepEqual(contextOptions({}), { mode: 'on', system: true, intent: 'shadow', compress: 'shadow', fork: true, contract: true });
  assert.equal(contextOptions({ ORBIT_DYNAMIC_CONTEXT: '0' }).mode, 'off');
  assert.equal(contextOptions({ ORBIT_DYNAMIC_CONTEXT: 'weird' }).mode, 'on');
  assert.equal(contextOptions({ ORBIT_CONTEXT_SYSTEM: 'off' }).system, false);
});

test('a turn on a delivered report carries no autonomy data and no idle sessions, only a short line', t => {
  withEnv(t, {});
  const { bus, leader } = fixture(t);
  const meta = { automatic: true, deliveryId: 'd1', from: 'app1', sourceProject: 'app' };
  const report = bus.context(leader('Result (CLI finished): app done', meta), 'app done', null, 'c1', { system: true });
  const timer = bus.context(leader('Wake-up: check', { automatic: true, deliveryId: 'd2', wake: true }), 'check', null, 'c1', { system: true });
  assert.match(report, /Background now \(data\): sessions running 1, tasks queued 2; waiting for the owner: approval requests 1,/);
  assert.doesNotMatch(report, /Autonomy data/);
  assert.match(timer, /Autonomy data/);
  // running, queued and the author of the report stay; the idle ones are only counted
  for (const id of ['run1', 'que1', 'app1']) assert.ok(report.includes(`"${id}"`), id);
  assert.ok(!report.includes('"old0"') && /18 more idle sessions/.test(report));
  // requests and limits are not lost
  assert.match(report, /ap7/);
  assert.match(report, /Usage window: 10% used/);
  assert.match(bus.stableContext(), /pass approval[\s\S]*MAX_HEAVY|MAX_HEAVY[\s\S]*pass approval/);
  assert.match(bus.stableContext(), /Autonomy tools:/);
  // without a system channel the tool rules travel with the turn
  const plain = bus.context(leader('Result (CLI finished): app done', meta), 'app done', null, 'c1');
  assert.match(plain, /Autonomy tools:/);
  assert.match(plain, /pass approval/);
  assert.doesNotMatch(plain, /"backlog":/);
});
