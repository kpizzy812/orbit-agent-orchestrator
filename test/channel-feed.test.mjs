process.env.ORBIT_LANG = 'en';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const { createChannel } = await import('../src/channel/channel.mjs');
const { createTmaServer } = await import('../src/miniapp/tma-server.mjs');
const { channelLink } = await import('../src/channel/channel-link.mjs');

const TOKEN = '123:TEST';
const OWNER = 7;
const sign = (user) => {
  const p = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify(user), query_id: 'q' });
  const check = [...p.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('\n');
  p.set('hash', createHmac('sha256', createHmac('sha256', 'WebAppData').update(TOKEN).digest()).update(check).digest('hex'));
  return `tma ${p}`;
};
const NOW = Date.parse('2026-12-20T12:00:00Z');
const cand = (id, status, extra = {}) => ({
  id, key: 'k', srcTitle: 'News One', url: `https://t.me/one_channel/${id}`, msgId: 1, text: `Post ${id} about bitcoin and more words for the feed`, links: [],
  date: new Date(NOW - Number(id.replace(/\D/g, '') || 1) * 60_000).toISOString(), hasMedia: false, status, at: NOW, updatedAt: NOW, rel: 8, ...extra,
});

async function setup(t, { statuses = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'feed-'));
  const sent = [];
  const channel = createChannel({
    dir, owner: OWNER, userbot: { configured: false, call: async () => { throw new Error('no userbot'); } },
    tg: async () => ({}), send: async (...a) => { sent.push(a); return { message_id: 1 }; }, now: () => NOW, run: async () => '',
  });
  Object.assign(channel.state.candidates, {
    a1: cand('a1', 'strong'), a2: cand('a2', 'carded', { text: 'Ethereum upgrade shipped today across all clients, details inside', hasMedia: true }),
    m1: cand('m1', 'mid', { rel: 5 }), n1: cand('n1', 'noise', { rel: 2 }), s1: cand('s1', 'skipped'),
    d1: cand('d1', 'draft', { draft: { body: '<p>Draft body</p>', n: 1, history: [] } }), p1: cand('p1', 'published', { publishedUrl: 'https://t.me/demo_channel/7' }),
    ...statuses,
  });
  const server = createTmaServer({ botToken: TOKEN, ownerId: OWNER, webDir: 'src/miniapp/web', api: { channel } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.close(); rmSync(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (path, { user = OWNER, body } = {}) => fetch(base + path, {
    method: body ? 'POST' : 'GET', headers: { ...(user ? { authorization: sign({ id: user }) } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { channel, call, base };
}

test('channel feed API: only the owner passes the initData check', async (t) => {
  const { call } = await setup(t);
  for (const [path, body] of [['/api/channel/list'], ['/api/channel/post?id=a1'], ['/api/channel/act', { id: 'a1', act: 'sk' }]]) {
    assert.equal((await call(path, { user: 0, body })).status, 401, `${path} without auth`);
    assert.equal((await call(path, { user: 8, body })).status, 401, `${path} for another user`);
  }
  assert.equal((await call('/api/channel/list')).status, 200);
});

test('channel feed API is absent when the assistant is off', async (t) => {
  const server = createTmaServer({ botToken: TOKEN, ownerId: OWNER, webDir: 'src/miniapp/web', api: { channel: null } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const res = await fetch(`http://127.0.0.1:${server.address().port}/api/channel/list`, { headers: { authorization: sign({ id: OWNER }) } });
  assert.equal(res.status, 404);
});

test('list: tabs, counts, newest first, search and paging', async (t) => {
  const { call } = await setup(t);
  const list = async (q) => (await call(`/api/channel/list?${new URLSearchParams(q)}`)).json();
  const important = await list({ tab: 'important' });
  assert.deepEqual(important.items.map((i) => i.id), ['a1', 'a2']);
  assert.deepEqual(important.counts, { important: 2, maybe: 1, noise: 2, drafts: 1, published: 1 });
  assert.equal(important.items[1].media, true);
  assert.equal(important.items[0].rel, 8);
  assert.equal((await list({ tab: 'noise' })).total, 2);
  assert.deepEqual((await list({ tab: 'drafts' })).items.map((i) => i.id), ['d1']);
  assert.deepEqual((await list({ tab: 'important', q: 'ETHEREUM' })).items.map((i) => i.id), ['a2']);
  const first = await list({ tab: 'noise', limit: '1' });
  assert.equal(first.items.length, 1);
  assert.equal(first.next, 1);
  const second = await list({ tab: 'noise', limit: '1', offset: String(first.next) });
  assert.equal(second.next, null);
  assert.notEqual(second.items[0].id, first.items[0].id);
});

test('post screen shows the full text, the draft and the actions of its state', async (t) => {
  const { call } = await setup(t);
  const draft = await (await call('/api/channel/post?id=d1')).json();
  assert.equal(draft.draft.body, 'Draft body');
  assert.deepEqual(draft.actions, ['pub', 'alt', 'rw', 'cx']);
  const strong = await (await call('/api/channel/post?id=a1')).json();
  assert.deepEqual(strong.actions, ['tr', 'rw', 'sk']);
  assert.equal(strong.draft, null);
  assert.equal((await call('/api/channel/post?id=nope')).status, 404);
});

test('actions run through the channel code: skip works once, unknown and finished posts are refused', async (t) => {
  const { call, channel } = await setup(t);
  const skip = await call('/api/channel/act', { body: { id: 'a1', act: 'sk' } });
  assert.equal(skip.status, 200);
  const body = await skip.json();
  assert.equal(body.post.status, 'skipped');
  assert.equal(body.post.tab, 'noise');
  assert.equal(channel.state.candidates.a1.status, 'skipped');
  assert.equal(channel.state.feedback.at(-1).v, 'skip');
  assert.equal((await call('/api/channel/act', { body: { id: 'a1', act: 'sk' } })).status, 409);   // already skipped
  assert.equal((await call('/api/channel/act', { body: { id: 'p1', act: 'pub' } })).status, 409);
  assert.equal((await call('/api/channel/act', { body: { id: 'a2', act: 'pub' } })).status, 409);   // no draft: nothing to publish
  assert.equal((await call('/api/channel/act', { body: { id: 'zz', act: 'sk' } })).status, 404);
  assert.equal((await call('/api/channel/act', { body: { id: 'a2', act: 'rw', instruction: '  ' } })).status, 400);
  assert.equal((await call('/api/channel/act', { body: { act: 'sk' } })).status, 400);
});

test('publishing needs the explicit action and a chosen channel', async (t) => {
  const { call, channel } = await setup(t);
  const res = await call('/api/channel/act', { body: { id: 'd1', act: 'pub' } });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.match(body.message, /First choose the channel/);
  assert.equal(channel.state.candidates.d1.status, 'draft');
});

test('feed button: private chat opens the web app, a group gets a startapp link, nothing without a Mini App', () => {
  const bot = { username: 'demo_channel', has_main_web_app: true };
  const url = 'https://app.example.com/';
  assert.match(channelLink({ url, owner: 7, chatId: 7, bot }).web_app.url, /channel=1/);
  assert.equal(channelLink({ url, owner: 7, chatId: -100, bot }).url, 'https://t.me/demo_channel?startapp=channel');
  assert.equal(channelLink({ url, owner: 7, chatId: -100, bot, shortName: "feed_app" }).url, 'https://t.me/demo_channel/feed_app?startapp=channel');
  assert.equal(channelLink({ url, owner: 7, chatId: -100, bot: {} }), null);
  assert.equal(channelLink({ url: '', owner: 7, chatId: 7, bot }), null);
});

test('/channel panel carries the feed button when a link is available', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'feed-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const make = (feedLink) => createChannel({ dir, owner: OWNER, userbot: { configured: false }, tg: async () => ({}), send: async () => ({}), now: () => NOW, run: async () => '', feedLink });
  const withLink = make(() => ({ text: 'Feed', url: 'https://t.me/x' })).panel(-100);
  assert.equal(withLink.reply_markup.inline_keyboard[0][0].text, 'Feed');
  assert.ok(withLink.reply_markup.inline_keyboard.flat().some((b) => b.callback_data === 'ch:src'));
  assert.ok(!make(() => null).panel(-100).reply_markup.inline_keyboard.flat().some((b) => b.text === 'Feed'));
});
