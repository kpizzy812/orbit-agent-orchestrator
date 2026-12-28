// The acceptance feed end to end: real git branches, real files, the real approvals; only Telegram and the CLIs are fakes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

process.env.ORBIT_LANG = 'en';
process.env.ORBIT_TZ = 'UTC';
const { createOrchestra } = await import('../src/orchestra/orchestra.mjs');
const { sharedCommits } = await import('../src/orchestra/feed.mjs');
const { resolveOutcomes } = await import('../src/bot/usage-outcome.mjs');
const { groupWorks } = await import('../src/bot/usage-profiles.mjs');
const { ownerWord } = await import('../src/orchestra/owner-words.mjs');
const { outcomeRows } = await import('../src/orchestra/outcome.mjs');
const { clipSeconds } = await import('../src/orchestra/shift-pictures.mjs');

const OWNER = 42, MINUTE = 60_000, HOUR = 60 * MINUTE;
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8' }).trim();
// The smallest file with the header the length is read from.
function mp4(seconds, salt = '') {
  const b = Buffer.alloc(64);
  b.write('ftypisom', 4, 'latin1');
  b.write('mvhd', 20, 'latin1');
  b.writeUInt32BE(1000, 36);
  b.writeUInt32BE(seconds * 1000, 40);
  return Buffer.concat([b, Buffer.from(salt)]);
}

function harness(t, { projects = ['game'] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feed-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'game'), data = path.join(dir, 'data');
  fs.mkdirSync(repo); fs.mkdirSync(data);
  git(repo, 'init', '-qb', 'main');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'tmp/\n');
  git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'start');
  const clock = { at: Date.now() }, state = { onboarding: { step: 'done' }, jobs: {} };
  const tasks = [], sent = [], requests = [], roster = [];
  let message = 100, turn = 0, up = true;
  const inspectBranch = async (project, workdir, branch) => {
    let head;
    try { head = git(repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`); } catch { return { head: null, merged: false }; }
    try { git(repo, 'merge-base', '--is-ancestor', head, 'main'); return { head, merged: true }; } catch { return { head, merged: false }; }
  };
  const bus = createOrchestra({ state, dir: data, owner: OWNER, now: () => clock.at, save() {}, agents: () => ['claude'], projects: () => ['game', 'shop'], sessions: () => roster,
    getProjectDir: () => repo, memory: { context: () => '', tool: () => ({ items: [] }), finish() {} }, scheduler: { list: () => [], cancel() {}, tick() {}, observe() {} },
    notifyApproval: async a => { requests.push(a); return { message_id: ++message }; }, updateCard() {}, inspectBranch,
    feedHost: {
      async headOf(cwd) {
        const [commit, at, subject] = git(cwd, 'log', '-1', '--format=%H%n%ct%n%s').split('\n'), branch = git(cwd, 'symbolic-ref', '--short', 'HEAD');
        return { branch, commit, subject, at: Number(at) * 1000, base: 'main' };
      },
      shared: (project, commit, other) => sharedCommits(async args => git(repo, ...args), commit, other),
      async send(card) { if (!up) throw new Error('down'); sent.push({ ...card, id: ++message }); return [message]; },
    },
    async submit(dest, text, meta) { tasks.push({ dest, text, meta }); return { taskId: tasks.length }; } });
  bus.configure({ chatId: OWNER, threadId: 0, agent: 'claude' });
  if (projects) bus.feed.configure({ projects, at: '20:00', tz: 'UTC' });
  const f = { bus, state, clock, tasks, sent, requests, repo, dir };
  f.network = value => { up = value; };
  f.cards = () => sent.filter(x => x.media);
  f.rows = () => state.orchestra.autonomy?.items || [];
  f.row = branch => f.rows().find(x => x.result?.branch === branch);
  f.commit = name => { const cwd = path.join(dir, name); fs.appendFileSync(path.join(cwd, `${name}.txt`), 'x\n'); git(cwd, 'add', '-A'); git(cwd, 'commit', '-qm', `Work on ${name}`); return git(cwd, 'rev-parse', 'HEAD'); };
  f.branch = name => {
    const cwd = path.join(dir, name);
    git(repo, 'worktree', 'add', '-q', '-b', name, cwd, 'main');
    fs.mkdirSync(path.join(cwd, 'tmp'));
    roster.push({ id: `s-${name}`, project: 'game', agent: 'claude', workdir: cwd, updatedAt: clock.at });
    f.commit(name);
    return cwd;
  };
  let clips = 0;
  // A session finishes its turn with the line of the feed.
  f.finish = async (name, show = {}, { seconds = 8, orchestra, line = true, salt } = {}) => {
    const cwd = path.join(dir, name);
    fs.writeFileSync(path.join(cwd, 'tmp', 'clip.mp4'), mp4(seconds, salt ?? `take ${++clips}`));
    const value = { clip: 'tmp/clip.mp4', change: `The ${name} looks better.`, unchecked: 'Not tried on a phone.', ...show };
    await bus.finish({ id: ++turn, projectKey: 'game', agentId: 'claude', prompt: 'x', workdir: cwd, orchestra }, `s-${name}`, `Done.${line ? `\nORBIT_SHOW ${JSON.stringify(value)}` : ''}`, true, undefined, { cwd });
  };
  f.ready = async (...names) => { for (const name of names) { f.branch(name); await f.finish(name); clock.at += 1000; } };
  const gen = () => state.orchestra.generation;
  f.said = (text, extra = {}) => ownerWord(++message, text, extra.via || 'text', { at: clock.at, ...extra });
  f.own = (text, extra = {}) => ({ leader: true, generation: gen(), ownerAsked: true, token: `turn-${++turn}`, ownerWords: [].concat(text).map(x => typeof x === 'string' ? f.said(x) : x), ...extra });
  f.tool = (route, op, args = {}) => bus.tool(route, { action: 'feed', op, ...args });
  f.show = () => f.tool(f.own('show the feed'), 'show');
  f.answer = (text, extra) => { clock.at += MINUTE; return f.tool(f.own(typeof text === 'string' ? f.said(text, extra) : text), 'decide'); };
  f.results = out => out.recorded.map(x => [x.card, x.result]);
  return f;
}

test('"the first three yes, redo the fourth": marks, a verbatim remark to the same session, one exact request', async t => {
  const f = harness(t);
  await f.ready('road', 'light', 'sound', 'car');
  const out = await f.show();
  assert.equal(out.shown, 4);
  const cards = f.cards();
  assert.deepEqual(cards.map(c => c.media.map(m => m.kind)), [['video'], ['video'], ['video'], ['video']]);
  assert.match(cards[0].caption, /1\/4 · game.*\n.*looks better\.\n.*Not checked: Not tried on a phone\./);
  const order = cards.map(c => /The (\w+) looks/.exec(c.caption)[1]);
  const result = await f.answer('the first three yes, redo the fourth: The car is too FAST, and "yes" is written on it');
  assert.deepEqual(f.results(result), [[1, 'accepted'], [2, 'accepted'], [3, 'accepted'], [4, 'sent_back']]);
  const back = f.tasks.at(-1);
  assert.equal(back.dest.id, `s-${order[3]}`);
  assert.equal(back.meta.continueSession, true);
  assert.ok(back.text.includes('The car is too FAST, and "yes" is written on it'));
  // Everything is answered: one request with exactly the accepted commits; a yes by itself started nothing.
  assert.equal(f.requests.length, 1);
  assert.equal(f.tasks.length, 1);
  const a = f.requests[0];
  assert.equal(a.status, 'pending');
  for (const name of order.slice(0, 3)) assert.ok(a.text.includes(`${name} @ ${f.row(name).result.commit}`));
  assert.ok(!a.text.includes(order[3]));
  assert.match(a.text, /Do not push and do not deploy/);
  assert.equal(git(f.repo, 'log', '--oneline', 'main').split('\n').length, 1);
  assert.deepEqual(outcomeRows(f.state.orchestra).map(x => x.status).sort(), ['accepted', 'accepted', 'accepted', 'rework']);
  assert.equal(outcomeRows(f.state.orchestra).find(x => x.status === 'rework').session, `s-${order[3]}`);
  // The new version returns to the feed.
  f.commit(order[3]);
  await f.finish(order[3], {}, { orchestra: { ...back.meta, leader: false, generation: f.state.orchestra.generation } });
  assert.equal((await f.show()).shown, 1);
  assert.match(f.cards().at(-1).caption, /version 2/);
});

test('an ambiguous answer records nothing and asks', async t => {
  const f = harness(t);
  await f.ready('road', 'light');
  await f.show();
  for (const [text, ask] of [['yes', /Several cards/], ['the first yes, but fix the light', /reservation|clear/], ['the first yes, the first no', /Two different/], ['the fifth yes', /no card 5/],
    ['the first yes?', /reservation/], ['not the first two yes', /not clear/], ['redo the first and the second: too dark', /One remark/]]) {
    const out = await f.answer(text);
    assert.deepEqual(out.recorded, [], text);
    assert.match(out.ask, ask, text);
  }
  assert.ok(f.rows().every(x => x.status === 'ready' && !x.outcomes));
  assert.equal(f.tasks.length + f.requests.length, 0);
  // A reply to the card says which one is meant.
  const out = await f.answer('yes', { replyTo: f.cards()[1].id });
  assert.deepEqual(f.results(out), [[2, 'accepted']]);
});

test('a bare yes with an approval request waiting asks; words of the feed never confirm a request', async t => {
  const f = harness(t);
  await f.ready('road');
  await f.show();
  await f.bus.tool({ leader: true, generation: f.state.orchestra.generation, automatic: true, token: 'x' }, { action: 'delegate', project: 'shop', agent: 'claude', text: 'Deploy shop build', approval: 'Deploy shop build' });
  assert.match((await f.answer('yes')).ask, /feed or about a request/);
  f.clock.at += MINUTE;
  const route = f.own(f.said('yes', { replyTo: f.cards()[0].id, via: 'voice' }));
  assert.deepEqual(f.results(await f.tool(route, 'decide')), [[1, 'accepted']]);
  const shop = f.requests.find(a => a.project === 'shop');
  await assert.rejects(f.bus.tool(route, { action: 'decide', op: 'confirm', id: shop.id }), /answered the acceptance feed/);
});

test('a moved branch: the yes does not count, the request closes, a new version needs a new clip', async t => {
  const f = harness(t);
  await f.ready('road', 'light');
  await f.show();
  const [first, second] = f.cards().map(c => /The (\w+) looks/.exec(c.caption)[1]);
  f.commit(first);
  const out = await f.answer('all yes');
  assert.deepEqual(f.results(out), [[1, 'moved'], [2, 'accepted']]);
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.requests[0].refs.map(r => r.branch), [second]);
  // It moves again after the yes, while the request waits.
  f.commit(second);
  await f.bus.approvals.closeStale({ force: true });
  assert.equal(f.requests[0].status, 'cancelled');
  await f.bus.feed.settle();
  assert.equal(f.requests.length, 1);
  assert.match(f.sent.at(-1).text, /yes no longer counts/);
  assert.equal(f.row(second).status, 'ready');
  // No clip of the new commit: no card, the session is asked once.
  const again = await f.show();
  assert.deepEqual([again.shown, again.asked], [0, 2]);
  assert.match(f.tasks.at(-1).text, /ORBIT_SHOW/);
  assert.equal((await f.show()).asked, 0);
  // The old clip again is not a new version.
  const seen = f.row(second).feed.seen.length;
  await f.finish(second);
  assert.equal((await f.show()).shown, 1);
  assert.equal(f.row(second).feed.seen.length, seen + 1);
});

test('the same clip and the same commit are not shown twice', async t => {
  const f = harness(t);
  f.branch('road');
  await f.finish('road', {}, { salt: 'one' });
  await f.show();
  assert.deepEqual(f.results(await f.answer('no, because it is dark')), [[1, 'discarded']]);
  assert.equal(f.row('road').outcomes.at(-1).reason, 'because it is dark');
  assert.ok(git(f.repo, 'rev-parse', 'road'));
  await f.finish('road', {}, { salt: 'two' });
  assert.equal((await f.show()).shown, 0);
  f.commit('road');
  await f.finish('road', {}, { salt: 'one' });
  assert.equal((await f.show()).shown, 0);
  assert.match(f.tasks.at(-1).text, /already been shown/);
});

test('silence carries a card over without a second list; next is the same by word', async t => {
  const f = harness(t);
  await f.ready('road', 'light');
  await f.show();
  const lines = f.sent.length;
  assert.deepEqual(f.results(await f.answer('the first next')), [[1, 'later']]);
  f.clock.at += 24 * HOUR;
  await f.bus.feed.settle();
  assert.equal(f.sent.length, lines);
  assert.equal((await f.show()).shown, 2);
  // An answer to yesterday's card of the same version still finds its card.
  const old = f.cards()[0];
  assert.deepEqual((await f.answer('yes', { replyTo: old.id })).recorded.length, 1);
});

test('only the owner\'s own words of this turn count', async t => {
  const f = harness(t);
  await f.ready('road');
  const early = f.said('the first yes');
  f.clock.at += MINUTE;
  await f.show();
  assert.match((await f.answer(early)).ask, /no answer to the feed/);
  assert.match((await f.answer(`the first yes ${'pasted page '.repeat(80)}`)).ask, /no answer to the feed/);
  assert.match((await f.tool(f.own([]), 'decide')).ask, /no answer to the feed/); // forwarded: the bot records no words
  for (const extra of [{ automatic: true }, { workerNotice: true }, { from: 's-1' }]) await assert.rejects(f.tool(f.own('the first yes', extra), 'decide'), Error);
  await assert.rejects(f.bus.tool({ leader: false, projectKey: 'game', generation: f.state.orchestra.generation }, { action: 'feed', op: 'decide' }), Error);
  const route = f.own('the first yes');
  assert.equal((await f.tool(route, 'decide')).recorded.length, 1);
  assert.match((await f.tool(route, 'decide')).ask, /no answer/);
  assert.equal(f.row('road').outcomes.length, 1);
});

test('money, deletion, access and live players stay out; long clips and a single picture are refused', async t => {
  const f = harness(t);
  for (const [name, change] of [['pay', 'Send refunds to the customers.'], ['wipe', 'Delete the old database.'], ['live', 'The new prices are on for live players.']]) { f.branch(name); await f.finish(name, { change }); }
  f.branch('long'); await f.finish('long', {}, { seconds: 22 });
  f.branch('single'); fs.writeFileSync(path.join(f.dir, 'single', 'tmp', 'a.png'), Buffer.from('\x89PNG0123456789abcdef', 'latin1'));
  await f.finish('single', { clip: null, pictures: ['tmp/a.png'] });
  f.branch('none'); await f.finish('none', { none: true });
  const out = await f.show();
  assert.deepEqual(out, { shown: 0, asked: 2, apart: 3, text: 'Nothing to show now. Sessions asked to film their results: 2. Not in the feed, they need a decision of their own: 3.' });
  assert.ok(f.tasks.some(x => /15 seconds or shorter, it is 22/.test(x.text)) && f.tasks.some(x => /one picture/.test(x.text)));
  assert.equal(clipSeconds(mp4(7)), 7);
});

test('the daily hour: clips are asked for an hour ahead, one feed a day, a failed delivery is tried again', async t => {
  const f = harness(t);
  const day = new Date(f.clock.at); day.setUTCHours(18, 0, 0, 0);
  f.clock.at = +day;
  f.bus.feed.configure({ projects: ['game'], at: '20:00', tz: 'UTC' });
  await f.ready('road');
  f.branch('quiet'); // a session that said nothing about its work
  await f.bus.feed.tick();
  assert.equal(f.tasks.length + f.sent.length, 0);
  f.clock.at = +day + 65 * MINUTE;
  await f.bus.feed.tick();
  assert.equal(f.cards().length, 0);
  assert.equal(f.tasks[0]?.dest.id, 's-quiet');
  f.clock.at = +day + 121 * MINUTE;
  f.network(false);
  await assert.rejects(f.bus.feed.tick());
  f.network(true);
  await f.bus.feed.tick();
  await f.bus.feed.tick();
  assert.equal(f.cards().length, 1);
  f.clock.at += HOUR;
  await f.bus.feed.tick();
  assert.equal(f.cards().length, 1);
});

test('changing his mind before the list is confirmed remakes the request without that result', async t => {
  const f = harness(t);
  await f.ready('road', 'light');
  await f.show();
  await f.answer('all yes');
  assert.equal(f.requests[0].refs.length, 2);
  assert.deepEqual(f.results(await f.answer('the second no, too noisy')), [[2, 'discarded']]);
  assert.equal(f.requests[0].status, 'cancelled');
  assert.equal(f.requests[1].refs.length, 1);
  // The leader's term changes: the unanswered request is made again, the yes stands.
  f.bus.approvals.withdraw(f.requests[1].id, { status: 'rejected', by: 'word', reason: 'no' });
  await f.bus.feed.settle({ force: true });
  assert.equal(f.requests.length, 2, 'a refused list is not offered again');
});

test('off by default, and its projects leave the review card', async t => {
  const f = harness(t, { projects: null });
  f.branch('road');
  await f.finish('road');
  assert.equal(f.rows().length, 0);
  assert.deepEqual(await f.tool(f.own('is the feed on'), 'status'), { on: false });
  await assert.rejects(f.tool(f.own('show'), 'show'), /off/);
  await f.tool(f.own('feed at 21:00 for the game'), 'set', { at: '21:00', projects: ['game'] });
  assert.equal(f.bus.feed.covers('game'), true);
  f.bus.autonomy.toggle(true);
  await f.finish('road');
  f.clock.at += HOUR;
  await f.bus.autonomy.tick();
  assert.equal(f.requests.length, 0);
});

// The real night of NIGHTSHIFT: a common build not yet in main, the bots session took the blood work of the hits session
// half-way, then the hits session went on. Neither branch contains the other.
test('an accepted branch that carries part of a result sent back names what comes along', async t => {
  const f = harness(t);
  const work = (name, ...subjects) => subjects.map(subject => {
    const cwd = path.join(f.dir, name);
    fs.appendFileSync(path.join(cwd, `${name}.txt`), `${subject}\n`); git(cwd, 'add', '-A'); git(cwd, 'commit', '-qm', subject);
    return git(cwd, 'rev-parse', 'HEAD');
  });
  const hits = f.branch('hits');
  const [, taken] = work('hits', 'Bullets jerk the body <part> they hit', 'Blood puffs back towards the shooter');
  f.branch('bots');
  work('bots', 'Bots see who sits in a car');
  git(path.join(f.dir, 'bots'), 'merge', '-q', '--no-edit', taken);
  work('hits', 'The film of hits, before and after');
  await f.finish('hits'); await f.finish('bots');
  await f.show();
  const n = name => f.cards().findIndex(c => c.caption.includes(`The ${name} looks`)) + 1;
  await f.answer(`${n('bots')} yes, redo ${n('hits')}: the pool grows too fast`);
  const [request] = f.requests, note = f.sent.at(-1).text;
  assert.match(request.summary, /not accepted: 1/);
  // "Work on hits" and the two blood commits; not the later film, not the merge.
  assert.match(request.text, /^hits: 3 commits, /m);
  assert.match(note, /The hits looks better.*The bots looks better.*commits: 3/);
  assert.ok(note.includes('Blood puffs back towards the shooter') && note.includes('&lt;part&gt;'));
  assert.ok(!note.includes('film of hits') && !note.includes('Merge'));
  assert.ok(!request.text.includes(git(hits, 'rev-parse', 'HEAD').slice(0, 10)));
});

test('separate branches are accepted without a warning', async t => {
  const f = harness(t);
  await f.ready('road', 'light');
  await f.show();
  await f.answer('the first yes, redo the second: too dark');
  assert.doesNotMatch(f.requests[0].summary, /not accepted/);
  assert.doesNotMatch(f.requests[0].text, /bring in parts/);
});

test('yes and redo of the feed reach usage accounting through the one shared field', async t => {
  const f = harness(t);
  await f.ready('road', 'light');
  // The journal of usage knows each result by the task that produced it.
  const records = f.rows().map(x => ({ at: x.run.taskId * MINUTE, start: 0, work: x.result.branch, session: x.run.session, task: String(x.run.taskId), project: 'game', agent: 'claude' }));
  await f.show();
  const n = name => f.cards().findIndex(c => c.caption.includes(`The ${name} looks`)) + 1;
  await f.answer(`${n('road')} yes, redo ${n('light')}: too dark`);
  assert.deepEqual(Object.fromEntries(resolveOutcomes(groupWorks(records), records, outcomeRows(f.state.orchestra))), { road: 'accepted', light: 'rework' });
});
