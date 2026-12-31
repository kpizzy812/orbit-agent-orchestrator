// The content topic against a fake Telegram: a forum that keeps messages and can refuse, hang or lose an answer.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { artifactScope, readArtifact } from '../src/bot/agent-artifacts.mjs';
import { createContent, UNDO_MS } from '../src/content/content.mjs';
import { prepareVideo } from '../src/content/media.mjs';

process.env.ORBIT_LANG = 'en';
const CHAT = -100_123_456_7890, OWNER = 123;
const refusal = (description, error_code = 400, parameters) => Object.assign(new Error(`TG failed: ${description}`), { tgData: { ok: false, description, error_code, parameters } });

function world(t, options = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const projects = path.join(home, 'projects'), data = path.join(home, 'data'), tmp = path.join(home, 'tmp');
  for (const dir of [projects, data, tmp]) fs.mkdirSync(dir);
  const put = (name, body = name) => { const file = path.join(projects, name); fs.writeFileSync(file, body); return file; };
  const w = { home, projects, data, put, messages: new Map(), topics: [], calls: [], notices: [], at: Date.parse('2026-12-31T12:00:00Z'), nextId: 100, trip: null, pinned: null, logs: [] };
  // trip(method, body): may throw before the message exists; return 'lost' to accept the message and lose the answer.
  const deliver = async (method, body, make, opts) => {
    await w.queue?.(method);
    opts?.onStart?.();
    w.calls.push({ method, body });
    const how = await w.trip?.(method, body);
    const result = make();
    if (how === 'lost') throw new Error('Telegram gateway timed out');
    return result;
  };
  const post = (body, fields) => { assert.ok(w.topics.includes(body.message_thread_id ?? body.threadId)); const id = ++w.nextId; w.messages.set(id, fields); return { message_id: id }; };
  const tg = (method, body, opts) => deliver(method, body, () => {
    if (method === 'createForumTopic') { const id = ++w.nextId; w.topics.push(id); w.topicName = body.name; return { message_thread_id: id }; }
    if (method === 'sendMessage') {
      if (!w.topics.includes(body.message_thread_id)) throw refusal('Bad Request: message thread not found');
      assert.equal(body.disable_notification, true, 'nothing in the topic makes a sound');
      return post(body, { text: body.text, markup: body.reply_markup });
    }
    if (method === 'pinChatMessage') { assert.equal(body.disable_notification, true); w.pinned = body.message_id; return true; }
    if (!w.messages.has(body.message_id)) throw refusal(`Bad Request: message to ${method === 'deleteMessage' ? 'delete' : 'edit'} not found`);
    if (method === 'deleteMessage') { w.messages.delete(body.message_id); return true; }
    const message = w.messages.get(body.message_id);
    message.text = body.text;
    message.markup = body.reply_markup;
    return { message_id: body.message_id };
  }, opts);
  const upload = async (where, file, opts) => {
    try {
      return { ok: true, result: await deliver(file.video ? 'sendVideo' : 'sendPhoto', file, () => {
        if (!w.topics.includes(where.threadId)) throw refusal('Bad Request: message thread not found');
        return post(where, { [file.video ? 'video' : 'photo']: file.name, bytes: file.bytes.toString(), caption: file.caption });
      }, opts) };
    } catch (error) { if (error.tgData) return error.tgData; throw error; }
  };
  const scope = artifactScope(projects, projects, { dataDir: data });
  w.open = () => { w.content = createContent({ dir: data, tmpDir: tmp, owner: OWNER, tg, upload, tz: 'UTC+3', now: () => w.at, forumChat: () => CHAT, link: (c, id) => `topic/${id}`,
    check: file => readArtifact(scope, file, { limit: 1e9, read: false }), prepare: async file => ({ path: file, meta: null, thumb: null, compressed: false }),
    notify: async (id, text) => { w.notices.push({ id, text }); return true; }, log: entry => w.logs.push(entry), ...options }); return w.content; };
  w.open();
  w.reel = (name = 'hydrant', extra = {}) => ({ op: 'add', project: 'demo', title: name, video_ru: put(`${name}-ru.mp4`), cover_ru: put(`${name}-ru.jpg`), video_en: put(`${name}-en.mp4`), cover_en: put(`${name}-en.jpg`),
    description_ru: `about ${name} <ru>`, comment_ru: 'which?', description_en: `about ${name}`, comment_en: 'pick', ...extra });
  w.settle = async () => { await w.content.idle(); await w.content.idle(); };
  w.add = async (...args) => { const out = await w.content.tool(w.reel(...args)); await w.settle(); return out.pack.id; };
  w.pack = id => w.content.state().packs.find(p => p.id === id);
  w.card = id => w.messages.get(w.pack(id).msgs.card.id);
  w.summary = () => w.messages.get(w.content.state().summary.id).text;
  w.buttons = id => (w.card(id).markup?.inline_keyboard || []).flat();
  w.press = async (id, text, from = OWNER) => {
    const button = w.buttons(id).find(b => b.text.includes(text));
    assert.ok(button, `${text}: ${JSON.stringify(w.buttons(id))}`);
    let toast;
    await w.content.callback({ from: { id: from }, data: button.callback_data, message: { message_id: w.pack(id).msgs.card.id, chat: { id: CHAT } } }, async x => { toast = x; });
    return toast;
  };
  w.pass = async ms => { w.at += ms; await w.content.tick(); await w.settle(); };
  w.shown = () => [...w.messages.values()].map(m => m.video || m.photo || m.text);
  return w;
}
const PLATFORMS = ['Insta RU', 'Insta EN', 'TikTok RU', 'TikTok EN'];

test('a pack arrives in order, the card is last, the summary is first and pinned once', async t => {
  const w = world(t), id = await w.add();
  const shown = w.shown();
  assert.equal(w.topicName, '🎬 Content');
  assert.match(shown[0], /What to publish/);
  assert.deepEqual(shown.slice(1, 5), ['hydrant-ru.mp4', 'hydrant-ru.jpg', 'hydrant-en.mp4', 'hydrant-en.jpg']);
  assert.equal(shown[5], '<b>Description RU</b>\n<pre>about hydrant &lt;ru&gt;</pre>');
  assert.equal(shown[6], '<b>Pinned comment RU</b>\n<pre>which?</pre>');
  assert.equal(shown.length, 10);
  assert.deepEqual(w.buttons(id).map(b => b.text), [...PLATFORMS, '🚫 Will not publish']);
  assert.ok(w.buttons(id).every(b => Buffer.byteLength(b.callback_data) <= 64));
  assert.equal(w.pinned, w.content.state().summary.id);
  await w.add('second', { date: '2027-01-02' });
  await w.add('third');
  assert.equal(w.calls.filter(c => c.method === 'pinChatMessage').length, 1);
  assert.equal(w.calls.filter(c => c.method === 'createForumTopic').length, 1);
  assert.match(w.summary(), /<b>demo<\/b> · stock for 3 d\./);
  assert.match(w.summary(), /Next: <b>second · 02\.01<\/b>\n2\. hydrant\n3\. third/);
});

test('a mark shows the time, a second press removes it, only the owner can press', async t => {
  const w = world(t), id = await w.add();
  assert.equal(await w.press(id, 'Insta RU'), '✅ Insta RU');
  assert.equal(w.buttons(id)[0].text, '✅ Insta RU 15:00');
  assert.match(w.card(id).text, /✅ Insta RU · 31\.12 15:00/);
  assert.match(w.summary(), /stock for 0 d\.\n⏳ Finish: hydrant \(Insta EN, TikTok RU, TikTok EN\)/);
  assert.match(await w.press(id, 'TikTok RU', 999), /Only the owner/);
  assert.equal(w.buttons(id)[2].text, 'TikTok RU');
  assert.match(await w.press(id, 'Insta RU'), /Mark removed/);
  assert.equal(w.buttons(id)[0].text, 'Insta RU');
  assert.match(w.summary(), /stock for 1 d\./);
});

test('all marks fold the pack after a pause; other messages and the files stay', async t => {
  const w = world(t), other = await w.add('other'), id = await w.add();
  const keep = new Set([...w.messages.keys()].filter(m => !Object.values(w.pack(id).msgs).some(x => x.id === m)));
  for (const name of PLATFORMS) await w.press(id, name);
  assert.deepEqual(w.buttons(id).map(b => b.text), ['↩️ Bring back']);
  const card = w.pack(id).msgs.card.id;
  await w.pass(UNDO_MS - 1);
  assert.equal(w.messages.size, 19, 'nothing is deleted during the pause');
  await w.pass(1);
  assert.equal(w.messages.get(card).text, '✅ hydrant · out 31.12');
  assert.deepEqual(w.messages.get(card).markup.inline_keyboard, []);
  assert.deepEqual(new Set(w.messages.keys()), new Set([...keep, card]));
  assert.equal(w.pack(other).status, 'ready');
  assert.ok(fs.existsSync(path.join(w.projects, 'hydrant-ru.mp4')));
  assert.doesNotMatch(w.summary(), /hydrant/);
  const sent = w.calls.length;
  await w.pass(UNDO_MS * 10);
  assert.equal(w.calls.length, sent, 'a quiet topic makes no calls');
});

test('"Bring back" takes back only the last press and leaves the pack whole', async t => {
  const w = world(t), id = await w.add(), before = w.messages.size;
  for (const name of PLATFORMS) await w.press(id, name);
  await w.pass(UNDO_MS / 2);
  assert.equal(await w.press(id, 'Bring back'), 'Brought back');
  await w.pass(UNDO_MS * 2);
  assert.equal(w.messages.size, before);
  assert.deepEqual(w.buttons(id).map(b => b.text), ['✅ Insta RU 15:00', '✅ Insta EN 15:00', '✅ TikTok RU 15:00', 'TikTok EN', '🚫 Will not publish']);
  assert.equal(w.notices.length, 1);
  assert.doesNotMatch(w.notices[0].text, /TikTok EN/);
  // "Will not publish" goes the same way.
  await w.press(id, 'Will not publish');
  await w.press(id, 'Bring back');
  assert.equal(w.pack(id).skippedAt, null);
  assert.equal(Object.keys(w.pack(id).marks).length, 3);
});

test('"Will not publish" on an untouched reel says so', async t => {
  const w = world(t), id = await w.add();
  await w.press(id, 'Will not publish');
  await w.pass(UNDO_MS);
  assert.equal(w.card(id).text, '🚫 hydrant · will not be published');
  assert.match(w.notices[0].text, /will not publish it further/);
});

test('the orchestrator gets one quiet event per batch, once, with reel, platform and time', async t => {
  const w = world(t), id = await w.add();
  await w.press(id, 'Insta RU');
  await w.pass(30_000);
  await w.press(id, 'Insta EN');
  await w.press(id, 'TikTok RU');
  await w.press(id, 'TikTok RU'); // on and off again: nothing to report
  await w.pass(30_000);
  assert.equal(w.notices.length, 0);
  await w.pass(30_000);
  assert.equal(w.notices.length, 1);
  assert.match(w.notices[0].text, new RegExp(`- hydrant \\(demo, id ${id}\\): published: Insta RU · 2026-12-31T12:00:00\\.000Z\\n- hydrant .*published: Insta EN · 2026-12-31T12:00:30`));
  assert.doesNotMatch(w.notices[0].text, /TikTok/);
  await w.pass(UNDO_MS * 3);
  assert.equal(w.notices.length, 1);
  await w.press(id, 'Insta EN');
  await w.pass(UNDO_MS);
  assert.match(w.notices[1].text, /mark removed, not published: Insta EN/);
});

test('an event the orchestrator could not take is offered again under the same id, also after a restart', async t => {
  let ready = false; const offered = [];
  const w = world(t, { notify: async (id, text) => { offered.push(id); return ready; } }), id = await w.add();
  await w.press(id, 'Insta RU');
  await w.pass(UNDO_MS);
  assert.equal(offered.length, 1);
  w.open();
  ready = true;
  await w.pass(UNDO_MS);
  assert.deepEqual(offered, [offered[0], offered[0]]);
  assert.equal(w.content.state().events.length, 0);
});

test('state survives a restart: marks, the pause and the unfinished delivery', async t => {
  let stop = false;
  const w = world(t, { stopping: () => stop });
  w.trip = method => { if (method === 'sendPhoto') stop = true; };
  const id = await w.add();
  assert.equal(w.messages.size, 3, 'summary, video, cover: then the bot was stopping');
  stop = false; w.trip = null;
  w.open();
  await w.pass(0);
  assert.equal(w.messages.size, 10);
  assert.equal(w.shown().filter(x => x === 'hydrant-ru.mp4').length, 1);
  for (const name of PLATFORMS) await w.press(id, name);
  w.open();
  assert.equal(w.pack(id).status, 'closing');
  await w.press(id, 'Bring back');
  await w.press(id, 'TikTok EN');
  w.open();
  await w.pass(UNDO_MS);
  assert.equal(w.messages.size, 2);
});

test('two calls at once and a repeated call make one pack', async t => {
  const w = world(t), args = w.reel();
  const [a, b] = await Promise.all([w.content.tool(args), w.content.tool({ ...args, title: 'Other name' })]);
  await w.settle();
  const c = await w.content.tool(args);
  await w.settle();
  assert.equal(b.duplicate, true);
  assert.equal(b.pack.id, a.pack.id);
  assert.equal(c.pack.id, a.pack.id);
  assert.equal(w.messages.size, 10);
});

test('a refusal keeps what arrived; the same call goes on from there', async t => {
  const w = world(t);
  w.trip = (method, body) => { if (method === 'sendVideo' && body.name.includes('-en')) throw refusal('Bad Request: wrong file'); };
  const args = w.reel(), { pack } = await w.content.tool(args);
  await w.settle();
  assert.equal(w.pack(pack.id).status, 'error');
  assert.match(w.summary(), /Did not arrive in full: hydrant/);
  const next = await w.add('next');
  assert.equal(w.pack(next).status, 'error', 'every pack tries on its own');
  await w.pass(UNDO_MS);
  assert.match(w.notices[0].text, /needs attention: Bad Request: wrong file/);
  w.trip = null;
  assert.equal((await w.content.tool(args)).duplicate, true);
  await w.settle();
  assert.equal(w.pack(pack.id).status, 'ready');
  assert.equal(w.shown().filter(x => x === 'hydrant-ru.mp4').length, 1);
});

test('a lost answer is never sent again by itself', async t => {
  const w = world(t), args = w.reel();
  w.trip = (method, body) => (method === 'sendVideo' && body.name === 'hydrant-ru.mp4' ? 'lost' : null);
  const { pack } = await w.content.tool(args);
  await w.settle();
  w.trip = null;
  assert.equal(w.pack(pack.id).status, 'unsure');
  await w.content.tool(args);
  w.open();
  await w.pass(UNDO_MS);
  assert.equal(w.shown().filter(x => x === 'hydrant-ru.mp4').length, 1);
  await assert.rejects(w.content.tool({ op: 'resume', id: pack.id }), /arrived/);
  const lost = [...w.messages].find(([, m]) => m.video)[0];
  await w.content.tool({ op: 'resume', id: pack.id, arrived: true, message: `https://t.me/c/1/2/${lost}` });
  await w.settle();
  assert.equal(w.messages.size, 10);
  for (const name of PLATFORMS) await w.press(pack.id, name);
  await w.pass(UNDO_MS);
  assert.equal(w.messages.size, 2, 'the found message is folded with the rest');
});

test('a crash in the middle of a call is an unknown outcome too', async t => {
  const w = world(t);
  let reached; const hung = new Promise(resolve => { reached = resolve; });
  w.trip = method => (method === 'sendVideo' ? (reached(), new Promise(() => {})) : null);
  const { pack } = await w.content.tool(w.reel());
  await hung;
  w.trip = null;
  w.open(); // a new process reads the state from disk
  await w.pass(0);
  assert.equal(w.pack(pack.id).status, 'unsure');
  assert.equal(w.calls.filter(c => c.method === 'sendVideo').length, 1);
  await w.content.tool({ op: 'resume', id: pack.id, arrived: false });
  await w.settle();
  assert.equal(w.messages.size, 10);
});

test('a restart while a message still waits for its turn is no loss: it is simply sent', async t => {
  const w = world(t);
  let reached; const waiting = new Promise(resolve => { reached = resolve; });
  w.queue = method => (method === 'sendVideo' ? (reached(), new Promise(() => {})) : null);
  const { pack } = await w.content.tool(w.reel());
  await waiting;
  assert.equal(w.content.sending(), false);
  w.queue = null;
  w.open();
  await w.pass(0);
  assert.equal(w.pack(pack.id).status, 'ready');
  assert.equal(w.messages.size, 10);
});

test('an unconfirmed topic stops all packs until it is answered for', async t => {
  const w = world(t);
  w.trip = method => (method === 'createForumTopic' ? 'lost' : null);
  await w.content.tool(w.reel());
  await w.content.tool(w.reel('second'));
  await w.settle();
  w.trip = null;
  await w.pass(UNDO_MS);
  assert.equal(w.topics.length, 1);
  assert.equal((await w.content.tool({ op: 'list' })).unconfirmed, 'topic');
  await w.content.tool({ op: 'resume', arrived: true, message: `https://t.me/c/1/${w.topics[0]}` });
  await w.settle();
  assert.equal(w.topics.length, 1);
  assert.equal(w.messages.size, 19);
});

test('edit changes a text in place, a new file moves the rest below it, marks stay', async t => {
  const w = world(t), id = await w.add(), first = { ...w.pack(id).msgs };
  await w.press(id, 'Insta RU');
  await w.content.tool({ op: 'edit', id, description_en: 'better words', title: 'Hydrant 2' });
  await w.settle();
  assert.deepEqual(Object.values(w.pack(id).msgs).map(m => m.id), Object.values(first).map(m => m.id));
  assert.match(w.messages.get(first.description_en.id).text, /better words/);
  assert.match(w.card(id).text, /Hydrant 2/);
  fs.writeFileSync(path.join(w.projects, 'hydrant-en.mp4'), 'a new cut');
  await w.content.tool({ op: 'edit', id, video_en: path.join(w.projects, 'hydrant-en.mp4'), comment_en: '' });
  await w.settle();
  const shown = [...w.messages.values()];
  assert.equal(shown.length, 9);
  assert.deepEqual(shown.map(m => m.video || m.photo).filter(Boolean), ['hydrant-ru.mp4', 'hydrant-ru.jpg', 'hydrant-en.mp4', 'hydrant-en.jpg']);
  assert.equal(shown.find(m => m.video === 'hydrant-en.mp4').bytes, 'a new cut');
  assert.equal(shown.at(-1).markup.inline_keyboard[0][0].text, '✅ Insta RU 15:00', 'the card is last again');
});

test('a summary deleted by hand comes back once, even when a press and a delivery need it together', async t => {
  const w = world(t), id = await w.add();
  w.messages.delete(w.content.state().summary.id);
  w.trip = method => new Promise(resolve => setTimeout(resolve, method === 'sendMessage' ? 5 : 0));
  await Promise.all([w.press(id, 'Insta RU'), w.content.tool(w.reel('second')), w.press(id, 'Insta EN')]);
  await w.settle();
  assert.equal([...w.messages.values()].filter(m => /What to publish/.test(m.text || '')).length, 1);
  assert.equal(w.messages.get(w.pinned)?.text, w.summary());
  assert.deepEqual(w.content.state().packs.map(p => p.status), ['ready', 'ready']);
  assert.match(w.summary(), /Finish: hydrant \(TikTok RU, TikTok EN\)/);
});

test('platforms are set per reel; one language offers only its own', async t => {
  const w = world(t);
  const own = await w.add('blades', { platforms: ['Blades TikTok', 'Blades Shorts'] });
  assert.deepEqual(w.buttons(own).map(b => b.text), ['Blades TikTok', 'Blades Shorts', '🚫 Will not publish']);
  const ru = await w.content.tool({ op: 'add', title: 'only ru', video_ru: w.put('only.mp4') });
  assert.deepEqual(ru.pack.platforms.map(p => p.name), ['Insta RU', 'TikTok RU']);
});

test('remove takes out only this pack; a refused deletion is reported, not hidden', async t => {
  const w = world(t), keep = await w.add('keep'), id = await w.add();
  await w.content.tool({ op: 'remove', id });
  await w.settle();
  assert.equal(w.messages.size, 10);
  assert.equal(w.pack(keep).status, 'ready');
  assert.ok(fs.existsSync(path.join(w.projects, 'hydrant-ru.mp4')));
  await w.press(keep, 'Will not publish');
  w.trip = method => { if (method === 'deleteMessage') throw refusal("Bad Request: message can't be deleted"); };
  await w.pass(UNDO_MS);
  await w.pass(UNDO_MS);
  assert.equal(w.pack(keep).status, 'done');
  assert.match(w.notices.map(n => n.text).join('\n'), /messages left in the topic.*can't be deleted/);
});

test('a deleted topic comes back with everything that is still waiting', async t => {
  const w = world(t), id = await w.add();
  w.topics.length = 0;
  w.messages.clear();
  await w.add('second');
  assert.equal(w.topics.length, 1);
  assert.equal(w.pack(id).status, 'ready');
  assert.equal(w.messages.size, 19);
});

test('wrong input is refused before anything is sent', async t => {
  const w = world(t), good = w.reel();
  for (const [change, error] of [[{ video_ru: path.join(w.projects, 'none.mp4') }, /video_ru: no such file/], [{ video_ru: path.join(w.data, 'content.json') }, /expected mp4/],
    [{ title: '' }, /title/], [{ date: '2027-02-31' }, /YYYY-MM-DD/], [{ platforms: ['A', 'A'] }, /platforms/], [{ description_ru: 'x'.repeat(3001) }, /3000/]]) {
    await assert.rejects(w.content.tool({ ...good, ...change }), error);
  }
  const outside = path.join(w.home, 'outside.mp4');
  fs.writeFileSync(outside, 'x');
  await assert.rejects(w.content.tool({ ...good, video_ru: outside }), /must stay/);
  fs.symlinkSync(outside, path.join(w.projects, 'link.mp4'));
  await assert.rejects(w.content.tool({ ...good, video_ru: path.join(w.projects, 'link.mp4') }), /must stay|same checkout/);
  assert.equal(w.calls.length, 0);
});

test('a video over the limit goes as a smaller copy; one that cannot be compressed fails with a reason', async t => {
  const has = (() => { try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); execFileSync('ffprobe', ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } })();
  if (!has) return t.skip('no ffmpeg');
  const limit = 700_000, w = world(t, { prepare: (file, o) => prepareVideo(file, { ...o, limit }) });
  const big = path.join(w.projects, 'big.mp4');
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=360x640:rate=30:duration=3', '-vf', 'noise=alls=40:allf=t', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '12', '-pix_fmt', 'yuv420p', big]);
  const size = fs.statSync(big).size;
  assert.ok(size > limit);
  const { pack } = await w.content.tool({ op: 'add', title: 'big', video_ru: big });
  await w.settle();
  assert.equal(w.pack(pack.id).status, 'ready', w.pack(pack.id).error);
  const sent = w.calls.find(c => c.method === 'sendVideo').body;
  assert.ok(sent.bytes.length <= limit);
  assert.match(sent.caption, /compressed copy/);
  assert.deepEqual([sent.meta.width, sent.meta.height, Math.round(sent.meta.duration)], [360, 640, 3]);
  assert.ok(sent.thumb.length > 0);
  assert.equal(fs.statSync(big).size, size, 'the original is only read');
  assert.deepEqual(fs.readdirSync(path.join(w.home, 'tmp')), []);
  const bad = await w.content.tool({ op: 'add', title: 'bad', video_ru: w.put('bad.mp4', 'x'.repeat(limit + 1)) });
  await w.settle();
  assert.equal(w.pack(bad.pack.id).status, 'error');
  assert.match(w.pack(bad.pack.id).error, /over the limit .* could not be compressed/);
  assert.equal(w.pack(pack.id).status, 'ready');
});

test('a card edit that failed is repeated until the card shows the truth', async t => {
  const w = world(t), id = await w.add();
  w.trip = method => { if (method === 'editMessageText') throw new Error('fetch failed'); };
  await w.press(id, 'Insta RU');
  assert.equal(w.buttons(id)[0].text, 'Insta RU');
  w.trip = null;
  await w.pass(UNDO_MS);
  assert.equal(w.buttons(id)[0].text, '✅ Insta RU 15:00');
});
