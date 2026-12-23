import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { checksIn, createRunEvidence, splitShell, testCounts } from '../src/agents/run-evidence.mjs';

const replay = (name) => {
  const evidence = createRunEvidence();
  for (const line of fs.readFileSync(new URL(`./fixtures/run-evidence/${name}.jsonl`, import.meta.url), 'utf8').split('\n')) evidence.line(line);
  const { reported, commands } = evidence.result();
  return { reported, commands: commands.map((c) => [c.kind, c.command, c.exitCode]), raw: commands };
};
const codes = (command, exitCode) => checksIn(command, exitCode).map((c) => [c.kind, c.command, c.exitCode]);

// claude*.jsonl and antigravity.jsonl are recorded runs with ids replaced; codex.jsonl and gemini.jsonl are written by hand
// from the event shapes these CLIs document.
test('every CLI: a passed test, a failed build, and a piped run whose exit code belongs to `tail`', () => {
  const expected = [['test', 'npm test', 0], ['build', 'npm run build', 3], ['test', 'npm test', null]];
  for (const name of ['claude', 'antigravity', 'codex']) {
    const run = replay(name);
    assert.equal(run.reported, true, name);
    assert.deepEqual(run.commands, expected, name); // codex: the declined lint never ran and is not listed
    assert.deepEqual(run.raw[0].tests, { passed: 1, failed: 0 }, name);
  }
});

test('Gemini names only non-zero exit codes, so its "success" proves nothing', () => {
  const run = replay('gemini');
  assert.deepEqual(run.commands, [['test', 'npm test', null], ['build', 'npm run build', 3], ['lint', 'npm run lint', null]]);
  assert.deepEqual(run.raw[0].tests, { passed: 1, failed: 0 });
});

test('Claude background command gets its exit code from the later notification', () => {
  assert.deepEqual(replay('claude-background').commands, [['build', 'npm run build', 3]]);
});

function claude(steps) {
  let at = 0;
  const evidence = createRunEvidence({ now: () => ++at });
  for (const [id, command, result] of steps) {
    if (command) evidence.line(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } }));
    if (result) evidence.line(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, ...result }] } }));
  }
  return evidence.result().commands;
}

test('a blocked command never ran; an unfinished or timed out one has no invented result', () => {
  assert.deepEqual(claude([['a', 'npm test', { is_error: true, content: 'PreToolUse:Bash hook error: blocked' }]]), []);
  assert.deepEqual(claude([['a', 'npm test', { is_error: true, content: '<tool_use_error>Blocked</tool_use_error>' }]]), []);
  assert.equal(claude([['a', 'npm test', null]])[0].exitCode, null);
  assert.equal(claude([['a', 'npm test', { is_error: true, content: 'Exit code 143\nCommand timed out' }]])[0].exitCode, 143);
  assert.equal(claude([['a', 'npm test', { content: 'Command running in background with ID: x' }]])[0].exitCode, null);
});

test('commands are ordered by when they finished and carry that time', () => {
  const list = claude([['a', 'npm test', null], ['b', 'npm run build', { content: '' }], ['a', null, { content: '# pass 2\n# fail 0' }]]);
  assert.deepEqual(list.map((c) => c.command), ['npm run build', 'npm test']);
  assert.ok(list[1].at > list[0].at);
});

test('a plain-text CLI and broken lines: nothing is known, nothing throws', () => {
  const evidence = createRunEvidence();
  for (const line of ['npm test passed', '{broken', '{}', 'null', '{"type":"text","x":1}', undefined, '{"event":"step_update"}'.slice(0, 9)]) evidence.line(line);
  assert.deepEqual(evidence.result(), { reported: false, commands: [] });
  for (const line of ['{"type":"assistant","message":null}', '{"type":"item.completed","item":{"type":"command_execution"}}', '{"event":"step_update"}']) evidence.line(line);
  assert.deepEqual(evidence.result(), { reported: true, commands: [] });
});

test('a zero exit code counts only when it is the check\'s own', () => {
  for (const command of ['npm test', 'cd web && npm test', 'cd web; npm test', 'npm test && echo ok', 'CI=1 npm test > out.log 2>&1', 'timeout 300 npm test',
    'set -o pipefail; npm test | tail -5', 'set -euo pipefail\nnpm test | tail\necho done', "bash -c 'npm test'", 'npm test # all of them', 'npm test &> log', 'rm x || true; npm test', 'sleep 1 & npm test']) {
    assert.deepEqual(codes(command, 0), [['test', 'npm test', 0]], command);
  }
  for (const command of ['npm test | tail', 'npm test |& tee log', 'npm test || true', 'npm test; echo done', 'npm test\necho done', 'npm test &', '! npm test',
    'if npm test; then echo ok; fi', 'for i in 1 2; do npm test; done', 'true || npm test && echo ok', '(npm test; true)', 'true || npm test', 'cat <<EOF\nx\nEOF\nnpm test']) {
    assert.deepEqual(codes(command, 0), [['test', 'npm test', null]], command);
  }
});

test('a non-zero exit code of a chain is the failure of the chain, not of a guessed link', () => {
  assert.deepEqual(codes('cd web && npm test', 1), [['test', 'npm test', 1]]);
  assert.deepEqual(codes('npm ci && npm test', 1), [['test', 'npm ci && npm test', 1]]);
  assert.deepEqual(checksIn('npm run lint && npm test', 1)[0].parts, ['npm run lint', 'npm test']);
  assert.deepEqual(codes('npm test && git push', 1), [['test', 'npm test && git push', 1]]);
  assert.deepEqual(codes('npm test; git push', 1), [['test', 'npm test', null]]);
  assert.deepEqual(codes('npm run lint && npm test', 0), [['lint', 'npm run lint', 0], ['test', 'npm test', 0]]);
});

test('an exit code printed by the command itself is evidence, found by the echo text', () => {
  const printed = (command, output) => checksIn(command, 0, output).map((c) => [c.command, c.exitCode]);
  assert.deepEqual(printed('npm test > log 2>&1; echo "exit=$?"; tail -3 log', 'exit=0\nok'), [['npm test', 0]]);
  assert.deepEqual(printed('npm test > log 2>&1; echo "exit=$?"', 'exit=7'), [['npm test', 7]]);
  assert.deepEqual(printed('npm test 2>&1 | tail -3\necho "exit ${PIPESTATUS[0]}"', 'x\nexit 1'), [['npm test', 1]]);
  assert.deepEqual(printed('npm test 2>&1 | tail -3; echo "exit $?"', 'x\nexit 0'), [['npm test', null]]); // that is the code of tail
  assert.deepEqual(printed('npm test; echo "exit $?"', 'no such line'), [['npm test', null]]);
  assert.deepEqual(printed('npm test; echo $?', '0\n1'), [['npm test', null]]); // two candidates
  assert.deepEqual(printed('npm run lint; echo "lint $?"; npm test; echo "test $?"', 'lint 0\ntest 1'), [['npm run lint', 0], ['npm test', 1]]);
});

test('what counts as a check', () => {
  const kind = (command) => checksIn(command, 0)[0]?.kind ?? null;
  const table = {
    test: ['npm t', 'npm run test:unit', 'npm --prefix web test', 'pnpm --filter app test', 'yarn test', 'bun test', 'npx vitest run', 'npm exec -- jest', 'pnpm exec playwright test',
      'node --test test/*.mjs', 'node --import x --test', 'python3 -m pytest -q', 'uv run pytest', 'poetry run pytest tests', 'go test ./...', 'cargo test', 'cargo nextest run', 'make test',
      './gradlew :app:test', 'mvn -q verify', 'bundle exec rspec', 'python manage.py test', 'dotnet test', 'vendor/bin/phpunit', 'deno test'],
    build: ['npm run build', 'yarn build', 'tsc -p .', 'vite build', 'next build', 'go build ./...', 'cargo build --release', 'docker build .', 'docker compose build', 'make', 'make -j4', './gradlew assemble'],
    lint: ['npm run lint', 'npm run typecheck', 'npm run check', 'npx eslint .', 'tsc --noEmit', 'npx tsc -p . --noEmit', 'ruff check .', 'mypy src', 'prettier --check .', 'cargo clippy', 'go vet ./...', 'node --check a.mjs'],
  };
  for (const [want, commands] of Object.entries(table)) for (const command of commands) assert.equal(kind(command), want, command);
  for (const command of ['grep "npm test" README.md', 'git commit -m "npm test"', 'echo npm test', 'npm install', 'npm run dev', 'cat test/a.mjs', 'pytest --collect-only', 'jest --help', 'npm view test',
    'prettier --write .', 'ruff format .', 'ls build', 'node build.mjs', 'docker ps', 'ssh host npm test', '']) assert.equal(kind(command), null, command);
});

test('a filtered run is not the whole suite', () => {
  const broad = (command) => checksIn(command, 0)[0].broad;
  for (const command of ['npm test', 'pytest -q', 'go test ./...', 'cargo test --release', 'npx vitest run']) assert.equal(broad(command), true, command);
  for (const command of ['node --test test/a.test.mjs', 'pytest tests/a.py', 'pytest -k name', 'npm test -- -t name', 'go test ./pkg', 'jest --onlyChanged']) assert.equal(broad(command), false, command);
});

test('shown commands hide secrets and the environment', () => {
  const shown = (command) => checksIn(command, 0)[0].command;
  assert.equal(shown('API_KEY=abc npm test -- --token=abc'), 'npm test -- --token=***');
  assert.equal(shown('npm test -- --password abc'), 'npm test -- --password ***');
  assert.equal(shown('npm test -- http://user:pw@127.0.0.1/x'), 'npm test -- http://***@127.0.0.1/x');
  assert.ok(shown(`npm test -- ${'a'.repeat(500)}`).length <= 160);
  assert.equal(checksIn('cd web && npm test', 0)[0].dir, 'web');
});

test('test counts come from the runner summary', () => {
  assert.deepEqual(testCounts('\u001b[32m\u2139 pass 12\u001b[0m\n\u2139 fail 1\n\u2139 cancelled 1'), { passed: 12, failed: 2 });
  assert.deepEqual(testCounts('Tests:       1 failed, 5 passed, 6 total'), { passed: 5, failed: 1 });
  assert.deepEqual(testCounts('      Tests  7 passed (7)'), { passed: 7, failed: 0 });
  assert.deepEqual(testCounts('===== 2 failed, 5 passed, 1 error in 0.12s ====='), { passed: 5, failed: 3 });
  assert.deepEqual(testCounts('test result: ok. 5 passed; 0 failed; 0 ignored\ntest result: FAILED. 1 passed; 2 failed; 0 ignored'), { passed: 6, failed: 2 });
  assert.deepEqual(testCounts(' Test Files  1 failed | 2 passed (3)\n      Tests  7 passed (7)'), { passed: 7, failed: 1 });
  assert.equal(testCounts('\u2139 pass 7'), null); // the "fail" line was cut off
  assert.equal(testCounts('all tests passed, trust me'), null);
});

test('splitting keeps quoted operators inside words', () => {
  assert.deepEqual(splitShell('echo "a && b" | cat').segments.map((s) => [s.words, s.op]), [[['echo', 'a && b'], '|'], [['cat'], '']]);
  assert.equal(splitShell('echo "unclosed').opaque, true);
});
