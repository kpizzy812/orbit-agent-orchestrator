// A request tied to a branch is checked against the real repository: it closes itself once the branch moves on.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.ORBIT_LANG = 'en';
const { connectOrchestra } = await import('../src/orchestra/orchestra-bot.mjs');
const OWNER = 42;

test('a card about a branch closes itself when the branch changes or reaches main', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'branch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, 'app');
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { stdio: 'pipe' });
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  const commit = name => { writeFileSync(join(repo, name), name); git('add', name); git('commit', '-qm', name); };
  commit('base');
  for (const name of ['orbit/one', 'orbit/two']) { git('switch', '-qc', name, 'main'); commit(name.replace('/', '-')); }
  git('switch', '-q', 'main');
  const state = { onboarding: { step: 'done' }, contexts: {}, jobs: {}, history: {} };
  const dm = { chatId: OWNER, threadId: 0, projectKey: '_root', agentId: 'a', convId: 'main' };
  const edits = [];
  const api = connectOrchestra({ state, dir: join(dir, 'data'), owner: OWNER, save() {}, getCtx: () => dm,
    getJobKey: c => `topic:${c.chatId}:${c.threadId}`, getProjectDir: () => repo,
    registry: { list: () => [{ id: 'a', resolvedBin: true }] }, trusted: false, listProjects: () => ['app'], activeJobs: new Map(),
    enqueueTask: () => ({ queued: false }), stopJob: () => true, createProjectTopic: async () => assert.fail('no topics'), topicDeepLink: () => '', log: () => {},
    tgSend: async () => ({ message_id: 7 }), editApproval: async (chatId, id, card) => edits.push(card) });
  t.after(() => api.close?.());
  api.configure({ chatId: OWNER, threadId: 0, agent: 'a' });
  const ask = summary => api.approvals.request({ project: 'app', agent: 'a', id: null }, summary, summary);
  const one = await ask('Merge orbit/one into main');
  const two = await ask('Merge orbit/two into main');
  assert.equal(api.approvals.get(one.id).ref.branch, 'orbit/one');
  await api.approvals.closeStale({ force: true });
  assert.equal(api.approvals.pending().length, 2);
  git('merge', '-q', '--no-ff', '-m', 'merge', 'orbit/one');
  git('switch', '-q', 'orbit/two'); commit('more'); git('switch', '-q', 'main');
  await api.approvals.closeStale({ force: true });
  assert.match(api.approvals.get(one.id).reason, /already in main/);
  assert.match(api.approvals.get(two.id).reason, /has changed/);
  await api.approvals.sweep();
  assert.ok(edits.length >= 2 && edits.every(card => !card.reply_markup.inline_keyboard.length), 'no button is left on them');
});
