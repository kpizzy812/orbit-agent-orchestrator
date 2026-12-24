process.env.ORBIT_LANG = 'en';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { assess, changesSince, commitLink, createProofCards, judgeRuns, PROOF_LIMITS, readReply, renderCard, snapshot } from '../src/bot/proof-card.mjs';

function repo(t, files = { 'a.mjs': 'one\n' }) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-proof-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const write = (name, text) => { fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true }); fs.writeFileSync(path.join(dir, name), text); };
  git('init', '-q', '-b', 'main');
  for (const [name, text] of Object.entries(files)) write(name, text);
  git('add', '-A');
  git('commit', '-qm', 'start', '--date', '2020-01-01T00:00:00Z');
  const commit = (message) => { git('add', '-A'); git('commit', '-qm', message); return git('rev-parse', 'HEAD'); };
  return { dir, git, write, commit };
}
const names = (list) => list.map((f) => f.path).sort();
const run = (...commands) => ({ reported: true, commands: (commands.length ? commands : [{}]).map((c, i) => ({ kind: 'test', dir: '', broad: true, parts: [c.command ?? 'npm test'], at: Date.now() + 1000 + i, tests: null, command: 'npm test', exitCode: 0, ...c })) });
const session = (dir, extra = {}) => ({ chatId: 1, threadId: 0, convId: 'conv', projectKey: 'app', agentId: 'claude', jobKey: 'k', workdir: dir, ...extra });
const changes = (extra = {}) => ({ top: '/x', base: 'b'.repeat(40), head: 'c'.repeat(40), branch: 'main', commits: [], foreign: 0, remote: null, url: null, files: [], uncommitted: [], lost: [], rewritten: false, ...extra });
const file = (p, changedAt = 0, extra = {}) => ({ path: p, added: 1, removed: 0, changedAt, ...extra });

// ---- git facts ----
test('committed, uncommitted, new and deleted files are the work of the run; earlier edits are not', async (t) => {
  const r = repo(t, { 'a.mjs': 'one\n', 'b.mjs': 'one\n', 'c.mjs': 'one\n', 'mine.txt': 'x\n', 'mixed.txt': 'x\n' });
  r.write('mine.txt', 'owner edit\n'); r.write('mixed.txt', 'owner edit\n'); r.write('note.txt', 'owner note\n');
  const before = await snapshot(r.dir);
  r.write('a.mjs', 'one\ntwo\n');
  r.git('add', 'a.mjs'); r.git('commit', '-qm', 'work'); // the owner's files stay uncommitted
  const head = r.git('rev-parse', 'HEAD');
  r.write('b.mjs', 'two\n'); fs.rmSync(path.join(r.dir, 'c.mjs')); r.write('src/new.mjs', 'x\n'); r.write('mixed.txt', 'owner edit\nagent edit\n');
  const c = await changesSince(before);
  assert.deepEqual(names(c.files), ['a.mjs', 'b.mjs', 'c.mjs', 'mixed.txt', 'src/new.mjs']);
  assert.deepEqual([...c.uncommitted].sort(), ['b.mjs', 'c.mjs', 'mixed.txt', 'src/new.mjs']);
  assert.equal(c.files.find((f) => f.path === 'mixed.txt').mixed, true);
  assert.deepEqual([c.head, c.branch, c.commits.length, c.remote, c.lost], [head, 'main', 1, null, []]);
  assert.ok(c.files.every((f) => f.changedAt > 0));
});

test('nothing changed, lost owner edits, a repository without commits and a plain folder', async (t) => {
  const r = repo(t);
  assert.deepEqual((await changesSince(await snapshot(r.dir))).files, []);
  r.write('a.mjs', 'owner edit\n');
  const before = await snapshot(r.dir);
  r.git('checkout', '--', 'a.mjs');
  assert.deepEqual((await changesSince(before)).lost, ['a.mjs']);

  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-proof-'));
  t.after(() => fs.rmSync(empty, { recursive: true, force: true }));
  fs.writeFileSync(path.join(empty, '.git'), 'gitdir: nowhere\n'); // not a repository, wherever the temp folder lives
  assert.equal(await snapshot(empty), null);
  fs.rmSync(path.join(empty, '.git'));
  assert.equal(await changesSince(null), null);
  execFileSync('git', ['init', '-q', empty]);
  const start = await snapshot(empty);
  fs.writeFileSync(path.join(empty, 'x.txt'), 'x\n');
  assert.deepEqual(names((await changesSince(start)).files), ['x.txt']);
});

test('pulled commits are not counted as work, a rewritten history is named, a pushed commit gets a link', async (t) => {
  const r = repo(t);
  const before = await snapshot(r.dir);
  r.write('a.mjs', 'pulled\n'); r.git('add', '-A');
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'old'], { cwd: r.dir, env: { ...process.env, GIT_COMMITTER_DATE: '2021-01-01T00:00:00Z' } });
  let c = await changesSince(before);
  assert.deepEqual([c.commits.length, c.foreign], [0, 1]);
  r.write('a.mjs', 'mine\n');
  const head = r.commit('mine');
  r.git('remote', 'add', 'origin', 'https://user:pw@github.com/demo/app.git');
  r.git('update-ref', 'refs/remotes/origin/main', head);
  c = await changesSince(before);
  assert.deepEqual([c.commits.length, c.foreign, c.remote, c.url], [1, 1, 'origin/main', `https://github.com/demo/app/commit/${head}`]);
  const later = await snapshot(r.dir);
  r.git('commit', '--amend', '-qm', 'amended');
  assert.equal((await changesSince(later)).rewritten, true);
});

test('a clean filter planted in the repository config is never started', async (t) => {
  const r = repo(t);
  const trap = path.join(r.dir, '..', `${path.basename(r.dir)}-trap`);
  t.after(() => fs.rmSync(trap, { force: true }));
  const before = await snapshot(r.dir);
  r.write('.gitattributes', '*.mjs filter=evil\n');
  r.git('config', 'filter.evil.clean', `touch ${trap}; cat`);
  r.git('config', 'diff.external', `touch ${trap}`);
  r.write('a.mjs', 'changed\n');
  const state = {}, cards = createProofCards({ state });
  const card = await cards.finish({ before, run: run(), session: session(r.dir) });
  await cards.diff(cards.get(card.id));
  assert.equal(fs.existsSync(trap), false);
});

test('commit links: only github.com, never with credentials', () => {
  assert.equal(commitLink('git@github.com:demo/app.git', 'abc'), 'https://github.com/demo/app/commit/abc');
  assert.equal(commitLink('https://token@github.com/demo/app', 'abc'), 'https://github.com/demo/app/commit/abc');
  for (const url of ['', 'https://example.com/demo/app', 'https://github.com.example.com/demo/app', '/srv/app.git', 'https://github.com/demo']) assert.equal(commitLink(url, 'abc'), null, url);
});

// ---- the verdict never overclaims ----
const status = (facts) => assess(facts)?.status ?? null;
test('green needs a test run with its own zero exit code after the last edit', () => {
  const changed = changes({ files: [file('a.mjs', 10)] });
  assert.equal(status({ run: run({ at: 20 }), changes: changed }), 'verified');
  assert.equal(status({ run: run({ at: 5 }), changes: changed }), 'partial', 'edited after the tests');
  assert.equal(status({ run: run({ at: 20, exitCode: null, tests: { passed: 9, failed: 0 } }), changes: changed }), 'partial', 'exit code hidden');
  assert.equal(status({ run: run({ at: 20, kind: 'build' }), changes: changed }), 'partial', 'a build is not a test');
  assert.equal(status({ run: run({ at: 20 }), changes: null }), 'partial', 'git unknown');
  assert.equal(status({ run: run({ at: 20 }), changes: { ...changed, lost: ['x'] } }), 'partial');
  assert.equal(status({ run: run({ at: 20, exitCode: null }), changes: changed }), 'unchecked');
  assert.equal(status({ run: run(), changes: changed, reply: 'All tests pass!' }), 'verified');
  assert.equal(status({ run: { reported: true, commands: [] }, changes: changed, reply: 'All tests pass!' }), 'unchecked', 'words are not evidence');
  assert.equal(status({ run: run({ at: 20, exitCode: 1 }), changes: changed }), 'failed');
  assert.equal(status({ run: run({ at: 20, exitCode: 0, tests: { passed: 5, failed: 1 } }), changes: changed }), 'failed', 'a swallowed failure');
  assert.equal(status({ run: run({ at: 20 }), changes: changed, ok: false }), 'failed');
  assert.equal(status({ run: run({ at: 20 }), changes: changed, critic: { status: 'mismatch', issues: ['Claimed commit does not exist in the repository.'] } }), 'failed');
});

test('no card for a conversation', () => {
  assert.equal(assess({ run: { reported: true, commands: [] }, changes: changes(), reply: 'Hello?' }), null);
  assert.equal(assess({ run: { reported: false, commands: [] }, changes: null, reply: 'Hello' }), null);
});

test('the last run of a check decides; an old failure is settled only by the same or a wider check', () => {
  const at = (over) => ({ kind: 'test', dir: '', broad: false, parts: [over.command], at: 1, tests: null, exitCode: 0, ...over });
  const failures = (...c) => judgeRuns(c).failed.map((x) => x.command);
  assert.deepEqual(failures(at({ command: 'npm test', exitCode: 1 }), at({ command: 'npm test' })), []);
  assert.deepEqual(failures(at({ command: 'npm test' }), at({ command: 'npm test', exitCode: 1 })), ['npm test']);
  assert.deepEqual(failures(at({ command: 'node --test a', exitCode: 1 }), at({ command: 'npm test', broad: true })), []);
  assert.deepEqual(failures(at({ command: 'npm test', exitCode: 1, broad: true }), at({ command: 'node --test a' })), ['npm test'], 'a narrow pass does not settle the suite');
  assert.deepEqual(failures(at({ command: 'npm test', exitCode: 1, dir: 'web' }), at({ command: 'npm test', broad: true, dir: 'api' })), ['npm test'], 'another package');
  assert.deepEqual(failures(at({ command: 'npm run lint && npm test', parts: ['npm run lint', 'npm test'], exitCode: 1 }), at({ command: 'npm run lint', kind: 'lint' }), at({ command: 'npm test' })), []);
  const again = judgeRuns([at({ command: 'npm test' }), at({ command: 'npm test', exitCode: null, at: 2 })]);
  assert.deepEqual([again.passed.length, again.unknown.length], [1, 0], 'a piped repeat without edits does not erase the proof');
  assert.equal(judgeRuns([at({ command: 'npm test' }), at({ command: 'npm test', exitCode: null, at: 9 })], [file('a', 5)]).unknown.length, 1);
});

test('what nobody checked is said out loud', () => {
  const text = (facts) => assess(facts).unchecked.join('\n');
  const css = changes({ files: [file('web/a.css')] });
  assert.match(text({ run: { reported: true, commands: [] }, changes: css }), /none were run[\s\S]*no screenshot/);
  assert.doesNotMatch(text({ run: run(), changes: css, receipts: [{ name: 'home.PNG', messageId: 5 }] }), /screenshot/);
  assert.match(text({ run: run(), changes: css, receipts: [{ name: 'home.png', messageId: null }] }), /no screenshot/, 'no Telegram receipt');
  assert.match(text({ run: { reported: false, commands: [] }, changes: css }), /does not report its commands/);
  assert.match(text({ run: run({ exitCode: null }), changes: css }), /Result not visible.*npm test/);
  assert.match(text({ run: run({ at: 1 }), changes: changes({ files: [file('a.mjs', 5)] }) }), /after the checks passed: a\.mjs/);
  assert.match(text({ run: run(), changes: css, shared: true }), /another session/);
  assert.match(text({ run: run(), changes: css, reply: 'See https://example.com/x\n\n**Not verified:**\n- live payments' }), /not opened: 1[\s\S]*The agent says: live payments/);
});

test('the reply is quoted: summary, question, what is needed', () => {
  const r = readReply('# Report\n\nThe **login** page remembers `user_name`.\n- faster\n\n---\n\nLong details.\n```\ncode?\n```\nNeeds from you: a new key.\n\nShall I deploy it?\nORBIT_EVIDENCE {}');
  assert.deepEqual(r.summary, ['The login page remembers user_name.', '• faster']);
  assert.equal(r.question, 'Shall I deploy it?');
  assert.deepEqual(r.needs, ['a new key.']);
  const needs = assess({ run: run(), changes: changes({ commits: [{ id: 'c'.repeat(40), subject: 's' }], files: [file('a')] }), reply: 'Done. Deploy?' }).needs.join('\n');
  assert.match(needs, /Deploy\?[\s\S]*Push or merge is your decision/);
});

// ---- the message ----
test('a card fits into one message, escapes everything and folds the reply when there is room', () => {
  const evil = '<b>x</b> & "q"';
  const many = changes({ files: Array.from({ length: 300 }, (_, i) => file(`src/${evil}/${'long'.repeat(20)}${i}.mjs`)), branch: evil, commits: [{ id: 'd'.repeat(40), subject: evil }] });
  const verdict = assess({ run: run({ command: `npm test -- ${evil}` }), changes: many, reply: `${evil}\n${'word '.repeat(2000)}` });
  const big = renderCard(verdict, { label: evil, reply: 'word '.repeat(2000), footer: evil });
  assert.equal(big.folded, false);
  assert.ok(big.text.replace(/<[^>]+>/g, '').length <= PROOF_LIMITS.text);
  assert.equal(/<b>x<\/b>/.test(big.text), false);
  const small = renderCard(assess({ run: run(), changes: changes({ files: [file('a')] }) }), { reply: '> quote\n\n```js\nlet a = 1 < 2;\n```\n**bold**' });
  assert.equal(small.folded, true);
  assert.equal((small.text.match(/<blockquote/g) || []).length, (small.text.match(/<\/blockquote>/g) || []).length);
  assert.doesNotMatch(small.text, /<blockquote expandable>(?:(?!<\/blockquote>)[\s\S])*<(?:blockquote|pre)/);
  assert.match(small.plain, /let a = 1 < 2;/);
  assert.doesNotMatch(small.plain, /<\/?(?:b|code|blockquote)/);
});

// ---- end to end over a real repository ----
test('a reply shown right above the card is not repeated in it', () => {
  const verdict = assess({ run: run(), changes: changes({ files: [file('a')] }), reply: 'Login works again.' });
  assert.match(renderCard(verdict, {}).plain, /Login works again/);
  assert.doesNotMatch(renderCard(verdict, { shownAbove: true }).plain, /Login works again/);
});

test('finish: facts from git, claims checked, buttons that work once and only in their chat', async (t) => {
  const r = repo(t);
  const state = {}, cards = createProofCards({ state });
  assert.equal(await cards.finish({ before: snapshot(r.dir), run: { reported: true, commands: [] }, reply: 'Hi', session: session(r.dir) }), null);

  let before = await snapshot(r.dir);
  r.write('a.mjs', 'two\n');
  const head = r.commit('work');
  const good = await cards.finish({ before, run: run(), reply: `Login works.\nORBIT_EVIDENCE {"files":["a.mjs"],"commit":"${head}"}`, session: session(r.dir), label: 'app' });
  assert.equal(good.status, 'verified');
  assert.match(good.text, /Login works\.[\s\S]*npm test[\s\S]*Files changed: 1[\s\S]*only on this machine[\s\S]*named in the reply exist/);
  assert.doesNotMatch(good.text, /ORBIT_EVIDENCE/);
  assert.deepEqual(good.reply_markup.inline_keyboard.flat().map((b) => b.callback_data), ['pf:a:1', 'pf:d:1']);

  before = await snapshot(r.dir);
  r.write('a.mjs', 'three\n');
  const bad = await cards.finish({ before, run: run({ command: 'npm run `x`', exitCode: 2 }), reply: `Everything is green.\nORBIT_EVIDENCE {"commit":"${'e'.repeat(40)}"}`, session: session(r.dir) });
  assert.equal(bad.status, 'failed');
  assert.match(bad.text, /exit code 2[\s\S]*does not match the facts/);
  assert.equal(cards.tap(`pf:f:${bad.id}`, 2).kind, undefined, 'another chat');
  const restored = createProofCards({ state: JSON.parse(JSON.stringify(state)) }); // buttons survive a restart
  const fix = restored.tap(`pf:f:${bad.id}`, 1);
  assert.equal(fix.kind, 'prompt');
  assert.match(fix.prompt, /npm run x[\s\S]*Do not push/);
  assert.deepEqual(fix.reply_markup.inline_keyboard.flat().map((b) => b.callback_data), [`pf:d:${bad.id}`]);
  assert.equal(restored.tap(`pf:a:${bad.id}`, 1).kind, undefined, 'single use');
  assert.equal(restored.release(bad.id).inline_keyboard.length, 2);
  assert.equal(restored.tap(`pf:f:${bad.id}`, 1).kind, 'prompt');
  assert.match(restored.tap('pf:a:1', 1).toast, /Nothing was pushed/);
  for (const junk of ['pf:x:1', 'pf:a:999', 'pf:a:', 'pf:a:1;', null]) assert.equal(cards.tap(junk, 1).kind, undefined);
});

test('the diff shows exactly the card\'s files, new ones included, and no secrets', async (t) => {
  const r = repo(t, { 'a.mjs': 'one\n', 'mine.txt': 'x\n' });
  r.write('mine.txt', 'owner secret plan\n');
  const cards = createProofCards({ state: {} }), before = await snapshot(r.dir);
  r.write('a.mjs', 'two\n'); r.write('new.mjs', 'fresh\n'); r.write('.env', 'KEY=hunter2\n');
  const card = await cards.finish({ before, run: run(), session: session(r.dir) });
  const small = await cards.diff(cards.tap(`pf:d:${card.id}`, 1).item);
  assert.match(small.html, /\+two[\s\S]*\+fresh/);
  assert.match(small.html, /left out: 1/);
  assert.doesNotMatch(small.html, /hunter2|owner secret/);

  const next = await snapshot(r.dir);
  r.write('a.mjs', 'line\n'.repeat(2000));
  r.git('add', 'a.mjs'); r.git('commit', '-qm', 'big');
  const big = await cards.finish({ before: next, run: run(), session: session(r.dir) });
  r.write('a.mjs', 'later edit\n');
  const shown = await cards.diff(cards.get(big.id));
  assert.match(shown.file.name, /\.diff$/);
  assert.doesNotMatch(shown.file.text, /later edit/, 'a committed result is shown as committed');
  fs.rmSync(r.dir, { recursive: true });
  assert.ok((await cards.diff(cards.get(big.id))).toast);
});

test('old cards are dropped and a broken store is repaired', async (t) => {
  const r = repo(t), state = { proofs: { items: [null, { id: 'x' }], seq: 'bad' } };
  let clock = 1e12;
  const cards = createProofCards({ state, now: () => clock });
  const commands = run();
  for (let i = 0; i < PROOF_LIMITS.keep + 3; i++) await cards.finish({ before: null, run: commands, session: session(r.dir) });
  assert.equal(state.proofs.items.length, PROOF_LIMITS.keep);
  clock += PROOF_LIMITS.keepMs;
  const { id } = await cards.finish({ before: null, run: commands, session: session(r.dir) });
  assert.deepEqual(state.proofs.items.map((x) => x.id), [id]);
});
