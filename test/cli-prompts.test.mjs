process.env.ORBIT_LANG = 'en';
import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { createCliPrompts, promptArgs } from '../src/agents/cli-prompts.mjs';
import { createAgentRegistry } from '../src/agents/agents.mjs';

// The request shapes are recorded from Claude Code 2.1.357 (`--permission-prompt-tool stdio`).
const question = (questions, id = 'req-q') => JSON.stringify({ type: 'control_request', request_id: id, request: { subtype: 'can_use_tool',
  tool_name: 'AskUserQuestion', display_name: 'AskUserQuestion', input: { questions }, tool_use_id: 'toolu_1', requires_user_interaction: true } });
const DB = { question: 'Which database?', header: 'Database', multiSelect: false,
  options: [{ label: 'Redis', description: 'In-memory store.' }, { label: 'Postgres', description: 'Relational.' }] };
const LANGS = { question: 'Which languages?', header: 'Languages', multiSelect: true, options: [{ label: 'Go' }, { label: 'Rust' }, { label: 'JS' }] };
const SUGGESTION = { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'curl -sI http://127.0.0.1:9' }], behavior: 'allow', destination: 'localSettings' };
const permission = (over = {}, id = 'req-p') => JSON.stringify({ type: 'control_request', request_id: id, request: { subtype: 'can_use_tool',
  tool_name: 'Bash', input: { command: 'curl -sI http://127.0.0.1:9', description: 'Send a request' }, permission_suggestions: [SUGGESTION],
  decision_reason: 'This command requires approval', tool_use_id: 'toolu_2', ...over } });

function harness(over = {}) {
  const h = { sent: [], opened: [], closed: [] };
  h.bridge = createCliPrompts({ write: (o) => h.sent.push(o), onOpen: (p) => { h.opened.push(p); }, onClose: (id, end) => h.closed.push({ id, ...end }), ...over });
  h.last = () => h.sent.at(-1)?.response;
  return h;
}
const tick = () => delay(5);

test('the flag is added only when a live stdin can carry the answer and nobody else is the host', () => {
  const claude = createAgentRegistry().getExact('claude');
  assert.deepEqual(promptArgs(claude.buildArgs({ prompt: 'x', liveStdin: true })), ['--permission-prompt-tool', 'stdio']);
  assert.deepEqual(promptArgs(claude.buildArgs({ prompt: 'x' })), []);
  assert.deepEqual(promptArgs(['--input-format', 'stream-json', '--permission-prompt-tool', 'mcp__own__ask']), []);
  assert.deepEqual(promptArgs(['--input-format', 'stream-json', '--permission-prompts=none']), []);
  for (const id of ['codex', 'gemini', 'agy']) assert.deepEqual(promptArgs(createAgentRegistry().getExact(id).buildArgs({ prompt: 'x' })), [], id);
});

test('ordinary output is left to the ordinary parser, even when it ends with a question or quotes the protocol', () => {
  const h = harness();
  assert.equal(h.bridge.feed('{"type":"result","result":"Should I push it?"}'), false);
  assert.equal(h.bridge.feed(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '{"type":"control_request"}' }] } })), false);
  assert.equal(h.bridge.feed('{"type":"assistant","message":{"kind":"control_request"}}'), false);
  assert.equal(h.bridge.feed('broken "control_request" {'), false);
  assert.equal(h.opened.length + h.sent.length, 0);
});

test('a chosen option goes back as the answer to the same request', async () => {
  const h = harness();
  assert.equal(h.bridge.feed(question([DB])), true);
  await tick();
  const [p] = h.opened;
  assert.deepEqual([p.kind, p.text, p.multi, p.options.map((o) => o.label)], ['question', 'Which database?', false, ['Redis', 'Postgres']]);
  assert.equal(h.bridge.answer(p.id, { choice: [1] }), true);
  assert.deepEqual(h.last(), { subtype: 'success', request_id: 'req-q', response: { behavior: 'allow', updatedInput: { questions: [DB], answers: { 'Which database?': 'Postgres' } } } });
  assert.deepEqual(h.closed, [{ id: p.id, outcome: 'answered', answer: 'Postgres' }]);
});

test('several questions are asked one by one and answered together', async () => {
  const h = harness();
  h.bridge.feed(question([DB, LANGS]));
  await tick();
  assert.equal(h.opened.length, 1);
  assert.equal(h.bridge.answer(h.opened[0].id, { text: '  my own: Mongo ' }), true);
  await tick();
  assert.equal(h.sent.length, 0, 'the CLI waits for all answers');
  assert.deepEqual([h.opened[1].step, h.opened[1].of, h.opened[1].multi], [2, 2, true]);
  assert.equal(h.bridge.answer(h.opened[1].id, { choice: [2, 0, 2] }), true);
  assert.deepEqual(h.last().response.updatedInput.answers, { 'Which database?': 'my own: Mongo', 'Which languages?': 'Go, JS' });
  assert.equal(h.bridge.pending(), 0);
});

test('a reply that does not fit is refused and the prompt stays open', async () => {
  const h = harness();
  h.bridge.feed(question([DB])); h.bridge.feed(permission());
  await tick();
  const [q, p] = h.opened;
  for (const bad of [{ choice: [] }, { choice: [0, 1] }, { choice: [7] }, { choice: ['0'] }, { text: '  ' }, { allow: true }, {}, null]) assert.equal(h.bridge.answer(q.id, bad), false, JSON.stringify(bad));
  for (const bad of [{ allow: 'yes' }, { allow: 1 }, { choice: [0] }, { text: 'ok' }, {}, null]) assert.equal(h.bridge.answer(p.id, bad), false, JSON.stringify(bad));
  assert.equal(h.sent.length, 0);
  assert.equal(h.bridge.pending(), 2);
});

test('allow once returns the original input and no rules', async () => {
  const h = harness();
  h.bridge.feed(permission());
  await tick();
  assert.deepEqual(h.opened[0].rules, ['Bash(curl -sI http://127.0.0.1:9)']);
  h.bridge.answer(h.opened[0].id, { allow: true });
  assert.deepEqual(h.last().response, { behavior: 'allow', updatedInput: { command: 'curl -sI http://127.0.0.1:9', description: 'Send a request' } });
});

test('"until the task ends" never writes to the settings and passes only allow rules', async () => {
  const h = harness();
  h.bridge.feed(permission({ permission_suggestions: [SUGGESTION, { type: 'setMode', mode: 'bypassPermissions', destination: 'session' }, { ...SUGGESTION, behavior: 'deny' }, { type: 'addRules', behavior: 'allow', rules: [{}] }, null] }));
  await tick();
  h.bridge.answer(h.opened[0].id, { allow: true, session: true });
  assert.deepEqual(h.last().response.updatedPermissions, [{ ...SUGGESTION, destination: 'session' }]);
  assert.equal(h.closed[0].outcome, 'allowed-session');
  h.bridge.feed(permission({ permission_suggestions: undefined }, 'req-2'));
  await tick();
  h.bridge.answer(h.opened[1].id, { allow: true, session: true });
  assert.equal('updatedPermissions' in h.last().response, false);
  assert.equal(h.closed[1].outcome, 'allowed', 'the card must not claim more than was granted');
});

test('a refusal carries the owner\'s words', async () => {
  const h = harness();
  h.bridge.feed(permission());
  await tick();
  h.bridge.answer(h.opened[0].id, { allow: false, text: 'use the local copy' });
  assert.equal(h.last().response.behavior, 'deny');
  assert.match(h.last().response.message, /use the local copy/);
});

test('only the first answer counts', async () => {
  const h = harness();
  h.bridge.feed(permission());
  h.bridge.feed(permission()); // the same request repeated
  await tick();
  assert.equal(h.opened.length, 1);
  assert.equal(h.bridge.answer(h.opened[0].id, { allow: false }), true);
  assert.equal(h.bridge.answer(h.opened[0].id, { allow: true }), false);
  assert.equal(h.sent.length, 1);
});

test('no answer in time is a refusal and a late answer does nothing', async () => {
  const h = harness({ timeoutMs: 30 });
  h.bridge.feed(permission()); h.bridge.feed(question([DB]));
  await delay(120);
  assert.deepEqual(h.sent.map((s) => s.response.response.behavior), ['deny', 'deny']);
  assert.deepEqual(h.closed.map((c) => c.outcome), ['timeout', 'timeout']);
  assert.equal(h.bridge.answer(h.opened[0].id, { allow: true }), false);
  assert.equal(h.sent.length, 2);
});

test('a card that cannot be delivered is a refusal', async () => {
  for (const onOpen of [() => false, async () => { throw new Error('Forbidden'); }, () => { throw new Error('sync'); }]) {
    const h = harness({ onOpen });
    h.bridge.feed(permission());
    await tick();
    assert.equal(h.last().response.behavior, 'deny');
    assert.equal(h.closed[0].outcome, 'undelivered');
  }
});

test('a request withdrawn by the CLI and a finished process close the prompt without an answer', async () => {
  const h = harness();
  h.bridge.feed(permission()); h.bridge.feed(question([DB, LANGS]));
  await tick();
  assert.equal(h.bridge.feed('{"type":"control_cancel_request","request_id":"req-p"}'), true);
  assert.equal(h.bridge.feed('{"type":"control_cancel_request","request_id":"unknown"}'), true);
  h.bridge.close();
  assert.deepEqual(h.closed.map((c) => c.outcome), ['cancelled', 'ended']);
  assert.equal(h.bridge.answer(h.opened[0].id, { allow: true }), false);
  assert.equal(h.sent.length, 0);
  assert.equal(h.bridge.feed(permission({}, 'late')), false);
});

test('a dead stdin is reported as an ended run, not as an accepted answer', async () => {
  const h = harness({ write: () => { throw new Error('EPIPE'); } });
  h.bridge.feed(permission());
  await tick();
  assert.equal(h.bridge.answer(h.opened[0].id, { allow: true }), false);
  assert.equal(h.closed[0].outcome, 'ended');
});

test('unknown and malformed requests are refused at once, so the CLI never hangs', async () => {
  const h = harness();
  const bad = [[], [{ ...DB, question: '' }], [{ ...DB, options: [{ label: 5 }] }], [DB, DB], [null], [{ ...DB, options: Array(21).fill({ label: 'x' }) }], 'text'];
  bad.forEach((q, i) => h.bridge.feed(question(q, `bad-${i}`)));
  assert.equal(h.sent.length, bad.length);
  assert.ok(h.sent.every((s) => s.response.response.behavior === 'deny'));
  h.bridge.feed('{"type":"control_request","request_id":"x","request":{"subtype":"elicitation"}}');
  assert.equal(h.last().subtype, 'error');
  h.bridge.feed('{"type":"control_request","request_id":"y","request":{"subtype":"can_use_tool","tool_name":"Bash"}}');
  assert.equal(h.last().subtype, 'error');
  await tick();
  assert.equal(h.opened.length, 0);
});
