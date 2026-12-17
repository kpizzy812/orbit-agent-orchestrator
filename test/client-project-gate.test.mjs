import test from 'node:test';
import assert from 'node:assert/strict';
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
  section('function projectsMenuPayload', 'function chatsMenuPayload'),
  '({ clientNeedsProject, clientProjectGate, projectsMenuPayload })',
].join('\n');

function make({ worker = true, admin = false, projects = [], state = {} } = {}) {
  const sent = [];
  const api = runInNewContext(code, {
    t: translate, langData, WORKER_MODE: worker, ADMIN_MODE: admin, PROJECTS_DIR: '/p', state,
    listProjects: () => projects, privacy: { isPrivate: () => false },
    tgSend: async (chatId, threadId, text, opts) => { sent.push({ chatId, text, ...opts }); },
    escapeHtml: x => x, getProjectLabel: k => (k === '_root' ? 'General' : k),
  });
  return { api, sent, state };
}
const ctx = projectKey => ({ chatId: 1, threadId: 0, projectKey, isTopic: false });
const buttons = msg => msg.reply_markup.inline_keyboard.flat().map(b => b.callback_data);

test('client without projects: no launch, clear next step, no auto-create, settings untouched', async () => {
  const state = { currentProject: '_root', currentAgent: 'codex', onboarding: { step: 'done', agentId: 'codex' }, models: { codex: 'm' } };
  const before = JSON.stringify(state);
  const { api, sent } = make({ state });
  assert.equal(await api.clientProjectGate(ctx('_root'), {}), true);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /first project/);
  assert.match(sent[0].text, /was not started/);
  assert.deepEqual([...buttons(sent[0])], ['new_project']);
  assert.equal(JSON.stringify(state), before);
});

test('client with one project: selected project passes; shared root is refused and never auto-selected', async () => {
  const { api, sent, state } = make({ projects: ['app'], state: { currentProject: '_root' } });
  assert.equal(await api.clientProjectGate(ctx('app'), {}), false);
  assert.equal(sent.length, 0);
  assert.equal(await api.clientProjectGate(ctx('_root'), {}), true);
  assert.deepEqual([...buttons(sent[0])], ['projects', 'new_project']);
  assert.equal(state.currentProject, '_root');
});

test('vanished or foreign folder falls to the picker, override of root is refused too', async () => {
  const { api, sent } = make({ projects: ['app'] });
  assert.equal(await api.clientProjectGate(ctx('gone'), {}), true);
  assert.equal(await api.clientProjectGate(ctx('app'), { projectKeyOverride: '_root' }), true);
  assert.equal(await api.clientProjectGate(ctx('_root'), { projectKeyOverride: 'app' }), false);
  assert.equal(sent.length, 2);
});

test('client project picker has no shared-root entry', () => {
  const { api } = make({ projects: ['app', 'b'] });
  const rows = api.projectsMenuPayload(ctx('app')).reply_markup.inline_keyboard.flat().map(b => b.callback_data);
  assert.ok(!rows.includes('select:_root'));
  assert.ok(rows.includes('select:app') && rows.includes('select:b'));
});

test('owner (personal and admin modes) is unchanged', async () => {
  for (const mode of [{ worker: false }, { worker: true, admin: true }]) {
    const { api, sent } = make({ ...mode, projects: [] });
    assert.equal(await api.clientProjectGate(ctx('_root'), {}), false);
    assert.equal(sent.length, 0);
    const rows = api.projectsMenuPayload(ctx('_root')).reply_markup.inline_keyboard.flat().map(b => b.callback_data);
    assert.ok(rows.includes('select:_root'));
  }
});

test('gate runs first in enqueueTask and re-entry state is not touched by it', () => {
  const body = section('async function enqueueTask', 'const jobKey = taskData.jobKeyOverride');
  assert.ok(body.indexOf('clientProjectGate') > 0 && body.indexOf('clientProjectGate') < body.indexOf('orchestra.prepare'));
  assert.doesNotMatch(section('async function clientProjectGate', 'function getProjectDir'), /state\.|saveState/);
});
