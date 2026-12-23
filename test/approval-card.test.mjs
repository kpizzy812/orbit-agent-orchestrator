import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connectOrchestra } from '../src/orchestra/orchestra-bot.mjs';
import { deliverCard } from '../src/orchestra/approval-card.mjs';

const owner = 42, channel = '@demo_channel', CARD = 7;
const tooMany = (after = 3) => Object.assign(new Error('TG editMessageText failed: Too Many Requests: retry after ' + after),
  { tgData: { ok: false, error_code: 429, parameters: { retry_after: after } } });
const keyboard = view => view.reply_markup.inline_keyboard.flat().map(b => b.callback_data);

function setup(t, hooks = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'approval-card-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const state = { onboarding: { step: 'done' }, contexts: {}, jobs: {}, history: {} };
  const dm = { chatId: owner, threadId: 0, projectKey: 'app', agentId: 'a', convId: 'main' };
  const published = [], edits = [], strips = [], sleeps = [];
  let card;
  const api = connectOrchestra({ state, dir, owner, save() {}, getCtx: () => dm,
    getJobKey: c => `topic:${c.chatId}:${c.threadId}`, getProjectDir: p => `/projects/${p}`,
    registry: { list: () => [{ id: 'a', resolvedBin: true }] }, trusted: false, listProjects: () => ['app'], activeJobs: new Map(),
    enqueueTask: () => ({ queued: false }), stopJob: () => true, createProjectTopic: async () => assert.fail('no topics'),
    topicDeepLink: () => '', log: () => {},
    tgSend: async (chatId, threadId, text, extra) => { card = { chatId, text, ...extra }; return { message_id: CARD }; },
    posts: { preview: () => ({ channel, text: 'Post body', format: 'html', previewId: 5 }),
      publish: async a => { published.push(a.id); await hooks.publish?.(); return { message_id: 900 + published.length }; } },
    editApproval: async (chatId, id, view) => { edits.push({ chatId, id, view }); await hooks.edit?.(edits.length, view); },
    stripApproval: async (chatId, id) => { strips.push({ chatId, id }); await hooks.strip?.(); },
    cardSleep: async ms => { sleeps.push(ms); } });
  t.after(() => api.close());
  return { api, dm, state, published, edits, strips, sleeps, card: () => card,
    async request() {
      await api.command(dm, '/orchestrator', 'on', false);
      const s = state.orchestra;
      return api.tool({ leader: true, generation: s.generation, chatId: s.chatId, threadId: s.threadId },
        { action: 'publish_post', mode: 'channel', channel, text: 'Post body' });
    } };
}

test('double press publishes once; repeated presses get a toast and the card loses its buttons', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const env = setup(t, { publish: () => gate });
  const { id, status } = await env.request();
  assert.equal(status, 'pending');
  const yes = keyboard(env.card()).find(d => d.startsWith('orch:yes:'));
  const toasts = [], editOrSend = () => assert.fail('the card must be edited in place, not resent');
  const press = () => env.api.callback(env.dm, yes, editOrSend, owner, CARD, text => { toasts.push(text); });
  const first = press();
  await new Promise(resolve => setImmediate(resolve));
  await press(); // while the post is still being sent
  release();
  await first;
  await press(); // after it was published
  assert.deepEqual(env.published, [id]);
  assert.equal(env.state.orchestra.approvals.find(a => a.id === id).status, 'published');
  assert.match(toasts[0], /in progress/i);
  assert.match(toasts[1], /already decided/i);
  const last = env.edits.at(-1);
  assert.equal(last.id, CARD);
  assert.match(last.view.text, /Published/);
  assert.deepEqual(keyboard(last.view), []);
});

test('a failed card edit is retried and the final card has no buttons', async t => {
  const env = setup(t, { edit: n => { if (n <= 2) throw tooMany(3); } });
  await env.request();
  const yes = keyboard(env.card()).find(d => d.startsWith('orch:yes:'));
  await env.api.callback(env.dm, yes, () => assert.fail('no resend'), owner, CARD, () => {});
  assert.equal(env.published.length, 1);
  assert.equal(env.edits.length, 3);
  assert.deepEqual(env.sleeps, [3250, 3250]);
  assert.match(env.edits[2].view.text, /Published/);
  assert.deepEqual(keyboard(env.edits[2].view), []);
  assert.equal(env.strips.length, 0);
});

test('when the text cannot be replaced, the keyboard is removed instead', async t => {
  const env = setup(t, { edit: () => { throw tooMany(200); } });
  await env.request();
  const yes = keyboard(env.card()).find(d => d.startsWith('orch:yes:'));
  await env.api.callback(env.dm, yes, () => assert.fail('no resend'), owner, CARD, () => {});
  assert.equal(env.published.length, 1);
  assert.equal(env.edits.length, 3);
  assert.deepEqual(env.strips, [{ chatId: owner, id: CARD }]);
  assert.ok(env.sleeps.every(ms => ms <= 60000));
});

test('deliverCard: not-modified counts as delivered, permanent errors skip retries, total failure is reported', async () => {
  const log = [], sleep = async () => {};
  assert.equal(await deliverCard({ edit: async () => { throw new Error('Bad Request: message is not modified'); }, sleep, log: e => log.push(e) }), 'edited');
  let edits = 0;
  assert.equal(await deliverCard({ edit: async () => { edits++; throw new Error("Bad Request: message can't be edited"); },
    strip: async () => {}, sleep, log: e => log.push(e) }), 'stripped');
  assert.equal(edits, 1);
  assert.equal(await deliverCard({ edit: async () => { throw new Error('fetch failed'); }, strip: async () => { throw new Error('fetch failed'); },
    attempts: 2, sleep, log: e => log.push(e) }), 'failed');
  assert.equal(log.at(-1).step, 'gave_up');
});

test('bot wiring: approval card edits and keyboard strips go through the Telegram scheduler as high priority', () => {
  const src = readFileSync(new URL('../src/bot/bot.mjs', import.meta.url), 'utf8');
  assert.match(src, /editApproval:\(chat_id,message_id,view\) => tg\('editMessageText',\{[^}]*\},\{priority:'high'\}\)/);
  assert.match(src, /stripApproval:\(chat_id,message_id\) => tg\('editMessageReplyMarkup',\{.*\},\{priority:'high'\}\)/);
});
