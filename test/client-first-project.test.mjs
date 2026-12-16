import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { t as translate, data as langData } from '../src/i18n.mjs';

const source = readFileSync(new URL('../src/bot/bot.mjs', import.meta.url), 'utf8');
function section(start, end) {
  const a = source.indexOf(start), b = source.indexOf(end, a);
  assert.ok(a >= 0 && b > a, start);
  return source.slice(a, b);
}
const code = [
  section('const clientMode', 'function getProjectDir'),
  section('const PROJECT_NAME', 'async function githubPayload'),
  `async function newProjectClick(data) {${section("  if (data === 'new_project') {", "  if (data === 'new_topic')").replace(/^  if \(data === 'new_project'\)/, 'if (data === \'new_project\')')} return 'unhandled'; }`,
  `async function nameEntered(rawText) { const pending = state.pendingAction[ctx.key]; ${section("    if (pending.type === 'new_project_empty') {", "    if (pending.type === 'new_topic') {")} return 'unhandled'; }`,
  `async function cancel() { ${section("  if (data === 'cancel_pending') {", "  if (data === 'new_chat')")} }`,
  '({ clientNeedsProject, clientProjectGate, createEmptyProject, newProjectClick, nameEntered, cancel })',
].join('\n');

function world(t, { existing = [] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'first-project-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const projects = path.join(root, 'projects');
  fs.mkdirSync(projects);
  for (const name of existing) fs.mkdirSync(path.join(projects, name));
  const state = { currentProject: '_root', currentAgent: 'codex', models: { codex: 'm' }, onboarding: { step: 'done', agentId: 'codex' }, pendingAction: {} };
  const ctx = { key: 'k', chatId: 1, threadId: 0, projectKey: '_root', isTopic: false };
  const sent = [], answers = [], shown = [];
  let currentData = '';
  const env = {
    t: translate, langData, WORKER_MODE: true, ADMIN_MODE: false, fs, path, PROJECTS_DIR: projects, state, ctx, chatId: 1, threadId: 0, isForumChat: false,
    saveState() {}, escapeHtml: x => x, getProjectLabel: k => k,
    listProjects: () => fs.readdirSync(projects, { withFileTypes: true }).filter(d => d.isDirectory() && !d.name.startsWith('.')).map(d => d.name).sort(),
    tgSend: async (chatId, threadId, text, opts) => sent.push({ text, ...opts }),
    answer: async text => answers.push(text), editOrSend: async p => shown.push(p),
    showProjectRepositories: async () => shown.push({ text: 'repos' }),
    mainMenuPayload: () => ({ text: 'menu', reply_markup: { inline_keyboard: [] } }),
    setCtxProject: (c, key) => { state.currentProject = key; ctx.projectKey = key; },
    getCtx: () => ({ ...ctx }), topicDeepLink: () => null, createProjectTopic: async () => ({ name: 't' }),
    Object, Array,
  };
  Object.defineProperty(env, 'data', { get: () => currentData });
  const api = runInNewContext(code, env);
  return { api, state, ctx, sent, answers, shown, projects, setData: d => { currentData = d; }, root };
}
const cancelOffered = msg => JSON.stringify(msg.reply_markup).includes('cancel_pending');

test('empty client: create → empty → name → first project selected, then the gate lets a task through, no git needed', async t => {
  const w = world(t);
  assert.equal(await w.api.clientProjectGate(w.ctx, {}), true);          // first task is refused with guidance
  w.setData('new_project');
  await w.api.newProjectClick('new_project');
  assert.equal(w.state.pendingAction.k.type, 'new_project');
  assert.deepEqual(fs.readdirSync(w.projects), []);                       // nothing created for the user
  w.setData('project_empty');
  await w.api.newProjectClick('project_empty');
  assert.equal(w.state.pendingAction.k.type, 'new_project_empty');
  await w.api.nameEntered('first-app');
  assert.deepEqual(fs.readdirSync(w.projects), ['first-app']);
  assert.equal(w.state.currentProject, 'first-app');
  assert.equal(w.state.pendingAction.k, undefined);
  assert.equal(w.state.currentAgent, 'codex');
  assert.deepEqual(w.state.models, { codex: 'm' });
  assert.equal(w.state.onboarding.step, 'done');
  assert.equal(await w.api.clientProjectGate(w.ctx, {}), false);          // the first task now reaches the queue
});

test('repeated clicks do not dead-end: second "empty" re-shows the prompt, second "create" restarts cleanly', async t => {
  const w = world(t);
  w.setData('new_project'); await w.api.newProjectClick('new_project');
  w.setData('project_empty'); await w.api.newProjectClick('project_empty');
  await w.api.newProjectClick('project_empty');
  assert.equal(w.answers.at(-1), 'Waiting for the folder name');
  assert.match(w.shown.at(-1).text, /folder name/);
  assert.equal(w.state.pendingAction.k.type, 'new_project_empty');
  w.setData('new_project'); await w.api.newProjectClick('new_project');
  assert.equal(w.state.pendingAction.k.type, 'new_project');
  assert.deepEqual(fs.readdirSync(w.projects), []);
});

test('name conflicts: file, archive-like, invalid and unwritable names keep the dialog open with a cancel button', async t => {
  const w = world(t, { existing: ['taken'] });
  fs.writeFileSync(path.join(w.projects, 'afile'), 'x');
  w.state.pendingAction.k = { type: 'new_project_empty' };
  for (const bad of ['afile', 'old-archive-123456', '../escape', '.hidden', 'a b']) {
    await w.api.nameEntered(bad);
    assert.ok(cancelOffered(w.sent.at(-1)), bad);
    assert.equal(w.state.pendingAction.k.type, 'new_project_empty', bad);
  }
  assert.deepEqual(fs.readdirSync(w.projects).sort(), ['afile', 'taken']);
  fs.chmodSync(w.projects, 0o500);
  if (process.getuid?.() !== 0) {
    await w.api.nameEntered('nope');
    assert.match(w.sent.at(-1).text, /permissions/);
    assert.equal(w.state.pendingAction.k.type, 'new_project_empty');
  }
  fs.chmodSync(w.projects, 0o700);
});

test('existing own folder is attached with an honest message, not recreated or wiped', async t => {
  const w = world(t, { existing: ['taken'] });
  fs.writeFileSync(path.join(w.projects, 'taken', 'keep.txt'), 'x');
  w.state.pendingAction.k = { type: 'new_project_empty' };
  await w.api.nameEntered('taken');
  assert.equal(w.state.currentProject, 'taken');
  assert.match(w.sent.at(-1).text, /already existed/);
  assert.equal(fs.readFileSync(path.join(w.projects, 'taken', 'keep.txt'), 'utf8'), 'x');
});

test('cancel returns to the menu, keeps the old selection and settings, and creates nothing', async t => {
  const w = world(t);
  w.state.pendingAction.k = { type: 'new_project_empty' };
  w.setData('cancel_pending');
  await w.api.cancel();
  assert.equal(w.state.pendingAction.k, undefined);
  assert.equal(w.state.currentProject, '_root');
  assert.equal(w.state.currentAgent, 'codex');
  assert.deepEqual(fs.readdirSync(w.projects), []);
  assert.equal(await w.api.clientProjectGate(w.ctx, {}), true);           // still no launch in the shared root
});

test('/projects clears a stale create dialog so the next message is not taken as a name', () => {
  const body = section("if (cmd === '/projects') {", "if (cmd === '/new')");
  assert.match(body, /new_project_empty/);
  assert.match(body, /delete state\.pendingAction/);
});
