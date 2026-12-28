// The acceptance feed: once a day, or when the owner asks, up to five results of the work, each with a short clip and
// two sentences. He answers by word or voice ("the first three yes, redo the fourth: too dark").
//
// A result is a `ready` row of the backlog (backlog.mjs), the feed keeps no store of its own; what the owner decided is
// the shared field of outcome.mjs. A yes is about one commit and merges nothing: the accepted commits of the day end in
// one ordinary approval request. The answer is read from the words the bot recorded, never from the model's retelling.
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { join } from 'node:path';
import { data, t } from '../i18n.mjs';
import { redact } from '../redact.mjs';
import { guardCategory } from './autonomy-guard.mjs';
import { readFeedAnswer, resolveFeedAnswer } from './feed-words.mjs';
import { defaultZone, nextTime, validTime, validZone } from './night.mjs';
import { markOutcome } from './outcome.mjs';
import { readable } from './owner-words.mjs';
import { clipSeconds, readClip, readPicture } from './shift-pictures.mjs';
import { ownTurn, wordKey } from './word-approvals.mjs';

const MINUTE = 60_000, HOUR = 60 * MINUTE;
export const FEED = Object.freeze({ at: '20:00', cards: 5, clipSeconds: 15 });
const PREPARE = HOUR;            // the sessions are asked for missing clips this long before the feed
const LATE = 3 * HOUR;           // a bot that was down at the hour still sends the feed within this time
const FRESH = 36 * HOUR;         // the work of the day
const NAMED = 3;
const SETTLE = 30 * MINUTE;      // quiet after the last answer: the list of the day is closed
const TRIES = 3, ASKS = 5, STALE_SHOWN = 3, USED = 200;
const requireThat = (ok, message) => { if (!ok) throw Object.assign(new Error(message), { status: 400 }); };
const line = (value, n) => typeof value === 'string' ? redact(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, n) : '';
const html = text => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

export const showInstruction = `This project has an evening acceptance feed: the owner decides from the phone by a clip. If your result is visible in the product and is committed on your branch, add one line to the final reply: ORBIT_SHOW {"clip":"tmp/before-after.mp4","change":"one sentence in the owner's language: what changed for the user","unchecked":"one sentence: what is not checked"}. The clip is an mp4 of up to ${FEED.clipSeconds} seconds that shows before and after, filmed on exactly the commit you deliver, inside the workspace; instead of it "pictures":["before.png","after.png"]. Nothing visible: ORBIT_SHOW {"none":true}.`;

export function parseShow(answer) {
  const found = String(answer || '').split(/\r?\n/).findLast(x => /^ORBIT_SHOW[ \t]+\{/.test(x) && x.length <= 4000);
  if (!found) return null;
  let value;
  try { value = JSON.parse(found.replace(/^ORBIT_SHOW[ \t]+/, '')); } catch { return null; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (value.none === true) return { none: true };
  return { clip: typeof value.clip === 'string' ? value.clip : null, pictures: Array.isArray(value.pictures) ? value.pictures.filter(x => typeof x === 'string').slice(0, 2) : [],
    change: line(value.change, 240), unchecked: line(value.unchecked, 240) };
}

// Live players and real money have requests of their own. guardCategory() knows money, deletion, access and messages.
const OWN = /\b(?:real[- ]money|live (?:server|economy|database)|(?:on|for|to) (?:the )?live players|production (?:players|users|database|data))\b/iu;
export function ownDecision(text) {
  const category = guardCategory(text);
  if (category && category !== 'deploy') return category;
  return OWN.test(text) || data('feed.own', /(?!)/u, { ORBIT_LANG: 'ru' }).test(text) ? 'live' : null;
}

// The commits two results have in common that are not in the main branch yet; merge commits are not counted.
// Those the other session made itself (its first-parent line) come first: they are what names its work.
// git(args) -> stdout in the project's repository.
export async function sharedCommits(git, commit, other) {
  const bases = [];
  for (const ref of ['refs/remotes/origin/main', 'refs/heads/main', 'refs/remotes/origin/master', 'refs/heads/master']) {
    try { await git(['rev-parse', '--verify', '--quiet', ref]); bases.push(`^${ref}`); } catch {}
  }
  const list = async args => String(await git(args)).split('\n').filter(Boolean);
  const mine = new Set(await list(['rev-list', '--no-merges', commit, ...bases]));
  const own = new Set(await list(['rev-list', '--no-merges', '--first-parent', other, ...bases]));
  const theirs = (await list(['log', '--no-merges', '--topo-order', '--format=%H%x09%s', other, ...bases]))
    .map(row => { const [id, ...subject] = row.split('\t'); return { commit: id, subject: subject.join('\t') }; }).filter(c => mine.has(c.commit));
  return [...theirs.filter(c => own.has(c.commit)), ...theirs.filter(c => !own.has(c.commit))];
}

// store, visible, inspectBranch, approvals, dispatch: the orchestrator's own. sessions(): its roster.
// shared(project, commit, other): sharedCommits of an accepted commit and another result's one.
// headOf(workdir): { branch, commit, at, subject, base } of a working copy, or null. send(card): delivers one card or a
// line of text, -> [message ids].
export function createFeed({ s, store, now, dir = null, visible, sessions, inspectBranch, approvals, dispatch, agents, headOf = async () => null, shared = async () => [], send = null, enabled = () => true,
  save = () => {}, log = entry => console.error(JSON.stringify(entry)) }) {
  const state = () => store.read().feed || {};
  const patch = fields => store.write(d => { d.feed = { ...(d.feed || {}), ...fields }; });
  const on = () => enabled() && Boolean(state().projects?.length);
  const covers = project => on() && state().projects.includes(project) && visible(project);
  const at = () => state().at || FEED.at, tz = () => state().tz || defaultZone();
  const rows = () => store.read().items.filter(x => covers(x.project));
  const change = (id, edit) => store.write(d => { const row = d.items.find(x => x.id === id); if (row) { edit(row); row.updatedAt = now(); } return row || null; });
  const folder = id => join(dir, 'feed', id);
  const drop = id => { if (dir && /^[a-f0-9-]{8,40}$/.test(id)) fs.rmSync(folder(id), { recursive: true, force: true }); };
  const filmed = x => Boolean(x.feed?.media?.length && x.feed.commit === x.result?.commit);
  const open = x => x.status === 'ready' && !x.review;
  // Waiting on a review card of the backlog: one place to decide at a time.
  const carded = x => (s.approvals || []).some(a => a.kind === 'review_batch' && ['pending', 'reviewing'].includes(a.status) && a.items.some(i => i.runId === x.run?.id));

  // ---------- results ----------
  // The branch has a new commit: a new version, which no earlier answer covers.
  function renew(row, commit, by = {}) {
    if (row.result?.commit !== commit) {
      if (row.feed?.shown || row.review) row.feed = { ...row.feed, version: (row.feed?.version || 1) + 1 };
      row.result = { ...row.result, commit };
      for (const key of ['request', 'none']) delete row.feed?.[key];
    }
    row.status = 'ready';
    delete row.review;
    row.run = { id: row.run?.id || randomUUID(), at: now(), ...row.run, ...by };
    row.feed ||= {};
  }
  function upsert({ project, branch, commit, title, by, id = null }) {
    return store.write(d => {
      const named = id && d.items.find(x => x.id === id && x.project === project);
      const row = named || d.items.findLast(x => x.project === project && x.result?.branch === branch && (x.status === 'ready' || x.feed && x.status !== 'cancelled') && !(x.status === 'done' && x.source?.kind !== 'feed'));
      if (row) {
        // The same commit again is the same result, whatever was decided about it.
        if (row.result?.commit === commit && (row.feed || row.review)) return row;
        renew(row, commit, by);
        row.result.branch = branch;
        row.updatedAt = now();
        return row;
      }
      if (d.items.length >= 450) return null; // the rest of the list is for the work itself
      const fresh = { id: randomUUID(), project, status: 'ready', triage: 'accepted', dependsOn: [], session: null, agent: null, source: { kind: 'feed', at: now() },
        title: line(title, 160) || branch, brief: '', impact: 0, run: { id: randomUUID(), at: now(), ...by }, result: { status: 'verified', branch, commit }, feed: {}, createdAt: now(), updatedAt: now() };
      d.items.push(fresh);
      return fresh;
    });
  }
  function keepMedia(id, cwd, show) {
    const files = [], problems = [];
    const clip = show.clip && cwd ? readClip(cwd, show.clip) : null, seconds = clip && clipSeconds(clip.bytes);
    if (show.clip && !clip) problems.push('the clip is not an mp4 file inside the workspace');
    else if (clip && !(seconds <= FEED.clipSeconds + 0.5)) problems.push(`the clip must be ${FEED.clipSeconds} seconds or shorter${seconds ? `, it is ${Math.round(seconds)}` : ''}`);
    else if (clip) files.push({ ...clip, kind: 'video' });
    if (!files.length && cwd) for (const p of show.pictures) { const picture = readPicture(cwd, p); if (picture) files.push({ ...picture, kind: 'photo' }); }
    if (files.length === 1 && files[0].kind === 'photo') { files.length = 0; problems.push('one picture does not show before and after'); }
    if (!files.length || !dir) return { media: [], problem: problems[0] || 'no clip and no pair of pictures' };
    drop(id);
    fs.mkdirSync(folder(id), { recursive: true, mode: 0o700 });
    const hash = createHash('sha256');
    const media = files.map((f, i) => {
      const name = `${i + 1}${f.kind === 'video' ? '.mp4' : f.name.slice(f.name.lastIndexOf('.')).toLowerCase()}`;
      fs.writeFileSync(join(folder(id), name), f.bytes, { mode: 0o600 });
      hash.update(f.bytes);
      return { name, kind: f.kind };
    });
    return { media, hash: hash.digest('hex') };
  }
  // Every finished run of a session in a project of the feed.
  async function finished(task, session, answer, ok, cwd) {
    if (!ok || !covers(task.projectKey) || task.orchestra?.leader) return null;
    const show = parseShow(answer);
    if (!show) return null;
    // A run of the backlog whose own check failed is not lifted into the feed.
    const run = task.orchestra?.backlogId;
    if (run && store.read().items.find(x => x.id === run)?.status !== 'ready') return null;
    const head = await headOf(cwd);
    if (!head || head.branch === head.base) return null;
    const seen = await inspectBranch?.(task.projectKey, null, head.branch);
    if (!seen?.head || seen.merged || seen.head !== head.commit) return null;
    const row = upsert({ project: task.projectKey, branch: head.branch, commit: head.commit, title: show.change || head.subject, id: task.orchestra?.feed || run,
      by: { session, agent: task.agentId, taskId: task.id } });
    if (!row || !open(row)) return row;
    if (show.none) return change(row.id, x => { x.feed = { ...x.feed, none: head.commit }; });
    const kept = keepMedia(row.id, cwd, show);
    // The very clip that was already shown is not a new result.
    const same = kept.hash && (row.feed.seen || []).includes(kept.hash) && row.feed.commit !== head.commit;
    if (same) drop(row.id);
    return change(row.id, x => {
      const problem = !show.change || !show.unchecked ? 'the line needs both sentences: change and unchecked' : same ? 'this clip has already been shown, film the new version' : kept.problem;
      x.feed = { ...x.feed, commit: head.commit, media: problem ? [] : kept.media, hash: kept.hash, change: show.change, unchecked: show.unchecked, ...(problem ? { problem } : {}) };
      if (!problem) { delete x.feed.problem; delete x.feed.asked; }
      if (x.source?.kind === 'feed' && show.change) x.title = show.change.slice(0, 160);
    });
  }
  // Work of the day whose session said nothing about it: found by its working copy.
  async function discover() {
    const latest = new Map();
    for (const x of sessions()) if (covers(x.project) && x.workdir && !(latest.get(x.workdir)?.updatedAt >= (x.updatedAt || 0))) latest.set(x.workdir, x);
    const working = store.read().items.filter(x => x.status === 'running').map(x => x.run?.session);
    for (const x of latest.values()) {
      if (working.includes(x.id)) continue; // its own check comes first
      const head = await headOf(x.workdir);
      if (!head || head.branch === head.base || now() - head.at > FRESH) continue;
      const seen = await inspectBranch(x.project, null, head.branch);
      if (!seen?.head || seen.merged || seen.head !== head.commit) continue;
      upsert({ project: x.project, branch: head.branch, commit: head.commit, title: head.subject, by: { session: x.id, agent: x.agent } });
    }
  }
  // Every row against its branch: gone and merged ones leave, a moved one becomes a new version.
  async function refresh() {
    for (const x of rows()) {
      const taken = x.status === 'done' && x.review?.status === 'accepted' && x.feed && !settled(x);
      if (!(open(x) || taken) || !x.result?.branch) continue;
      const seen = await inspectBranch(x.project, null, x.result.branch);
      if (!seen) continue;
      if (!seen.head || seen.merged) {
        change(x.id, row => { row.status = seen.head ? 'done' : 'cancelled'; row.feed = { ...row.feed, closed: true }; });
        drop(x.id);
      } else if (seen.head !== x.result.commit) change(x.id, row => renew(row, seen.head));
    }
    if (dir) try { for (const id of fs.readdirSync(join(dir, 'feed'))) if (!store.read().items.some(x => x.id === id && open(x))) drop(id); } catch {}
  }
  const requestOf = x => x.feed?.request ? approvals.get(x.feed.request) : null;
  // Its list of the day has been put to the owner and still stands, or he answered it.
  const settled = x => Boolean(x.feed?.closed || x.feed?.request && !lapsed(requestOf(x)));
  // Closed by the server (a branch moved, a new orchestrator term) or run out: the yes stands, the request has to be made again.
  const lapsed = a => !a || a.status === 'expired' || (a.status === 'cancelled' && (a.by === 'server' || !a.revoked));

  const aboutOf = x => `${x.feed?.change || x.title}\n${x.feed?.unchecked || ''}\n${x.title}`;
  function sorted() {
    const twins = new Set(), list = rows().filter(x => open(x) && !carded(x) && x.feed?.none !== x.result?.commit);
    const turn = x => !x.feed?.shown ? 1 : x.feed.shown < STALE_SHOWN ? 0 : 2; // carried over, new, ignored for days
    list.sort((a, b) => turn(a) - turn(b) || (turn(a) === 1 ? b.updatedAt - a.updatedAt : a.updatedAt - b.updatedAt));
    const unique = list.filter(x => { const key = `${x.project}:${x.result.commit}`; return !twins.has(key) && twins.add(key); });
    return { apart: unique.filter(x => ownDecision(aboutOf(x))), ready: unique.filter(x => filmed(x) && !ownDecision(aboutOf(x))), bare: unique.filter(x => !filmed(x) && !ownDecision(aboutOf(x))) };
  }

  // ---------- messages to the working sessions ----------
  const toSession = (x, text, meta) => dispatch(sessions().find(r => r.id === x.run?.session && r.project === x.project) || (() => { throw new Error(t('The session is unavailable or not allowed.')); })(),
    text, { automatic: true, from: 'orchestrator', noForward: true, chain: ['orchestrator'], continueSession: true, feed: x.id, ...meta });
  async function askClips(list) {
    let asked = 0;
    for (const x of list) {
      if (asked >= ASKS) break;
      // Once per commit; a clip that did not fit is asked for once more with the reason.
      const key = `${x.result.commit}:${x.feed?.problem || ''}`;
      if (x.feed?.asked === key || !x.run?.session) continue;
      try {
        await toSession(x, `The evening acceptance feed has no card for your branch ${x.result.branch} at ${x.result.commit}${x.feed?.problem ? `: ${x.feed.problem}` : ''}. Do not start new work. Film the result on the current commit of the branch and finish with the line.\n${showInstruction}\nNo push, merge or deploy.`, {});
        asked++;
        change(x.id, row => { row.feed = { ...row.feed, asked: key }; });
      } catch (error) { log({ event: 'orchestra.feed.ask', item: x.id, error: line(error?.message, 200) }); }
    }
    return asked;
  }

  // ---------- the feed ----------
  const packed = () => (state().pack?.cards || []).map(c => ({ ...c, item: store.read().items.find(x => x.id === c.id) })).filter(c => c.item);
  // Still waiting for an answer in the version that was shown.
  const waiting = c => open(c.item) && c.item.result.commit === c.commit && !c.later;
  function caption(x, n, total) {
    return [`<b>${n}/${total} · ${html(x.project)}</b>${x.feed.version > 1 ? ` · ${t('version {n}', { n: x.feed.version })}` : ''}`, html(x.feed.change), `<i>${t('Not checked: {text}', { text: html(x.feed.unchecked) })}</i>`].join('\n');
  }
  let busy = false;
  // -> { shown, asked, apart }
  async function show({ filmFirst = false } = {}) {
    requireThat(on() && send, t('The acceptance feed is off. Turn it on: /orchestrator feed HH:MM project[,project]'));
    requireThat(!busy, t('The feed is already being prepared.'));
    busy = true;
    try {
      await settle({ force: true });
      await discover();
      await refresh();
      const { ready, bare, apart } = sorted();
      const asked = await askClips(bare);
      if (filmFirst) return { shown: 0, asked, apart: apart.length };
      const list = ready.slice(0, FEED.cards), cards = [];
      for (const [i, x] of list.entries()) {
        let media;
        try { media = x.feed.media.map(m => ({ ...m, bytes: fs.readFileSync(join(folder(x.id), m.name)) })); } catch { change(x.id, row => { row.feed.media = []; }); continue; }
        try {
          const messages = await send({ media, caption: caption(x, i + 1, list.length) });
          if (!messages?.length) continue;
          cards.push({ id: x.id, n: i + 1, commit: x.result.commit, messages });
          change(x.id, row => { row.feed = { ...row.feed, shown: (row.feed.shown || 0) + 1, seen: [...new Set([...(row.feed.seen || []), row.feed.hash])].slice(-10) }; });
        } catch (error) { log({ event: 'orchestra.feed.card', item: x.id, error: line(error?.message, 200) }); }
      }
      if (cards.length) {
        // Older cards stay known: an answer to one of them is recognized and refused when its version is gone.
        patch({ pack: { id: randomUUID().slice(0, 8), at: now(), cards }, past: [...(state().past || []), ...(state().pack?.cards || []).map(({ id, commit, messages }) => ({ id, commit, messages }))].slice(-40) });
        const tail = [t('Answer by word or voice: "the first three yes, redo the fourth: ...", "no, because ...", "next". Silence moves a card to tomorrow. A yes merges nothing: one request with the list comes at the end.'),
          apart.length ? t('Not in the feed, they need a decision of their own: {count}.', { count: apart.length }) : ''].filter(Boolean).join('\n');
        await Promise.resolve(send({ text: tail })).catch(() => {});
      }
      requireThat(cards.length || !list.length, t('The cards could not be sent.'));
      return { shown: cards.length, asked, apart: apart.length };
    } finally { busy = false; }
  }

  // ---------- the owner's answer ----------
  const refuse = question => ({ recorded: [], ask: question });
  async function decide(route) {
    requireThat(ownTurn(route), t('This turn is not the owner\'s own message.'));
    const cards = packed();
    requireThat(cards.length, t('The feed has not been shown yet.'));
    const used = state().words || [], pack = state().pack;
    const words = readable(route.ownerWords).filter(w => w.at >= pack.at && !used.includes(wordKey(w)) && !(s.wordUses?.[wordKey(w)]?.length));
    const answers = new Map(), spent = [];
    for (const w of words) {
      const read = readFeedAnswer(w.text);
      if (!read) continue;
      const card = w.replyTo ? cards.find(c => c.messages.includes(w.replyTo)) : null;
      const old = !card && w.replyTo ? (state().past || []).findLast(c => c.messages.includes(w.replyTo)) : null;
      const again = old && cards.find(c => c.id === old.id && c.commit === old.commit);
      if (old && !again) return refuse(t('That card is from an earlier feed and its version is no longer current.'));
      const replied = (card || again)?.n ?? null;
      // A bare yes with a request waiting beside the feed may be about the request.
      if (replied == null && read.commands?.some(c => !c.who) && approvals.pending().length) return refuse(t('Requests are waiting too. Is this about the feed or about a request?'));
      const out = resolveFeedAnswer(read, cards.map(c => ({ n: c.n, open: waiting(c) })), replied);
      if (out.problem) return refuse(out.problem);
      for (const a of out.answers) {
        if (answers.has(a.n) && answers.get(a.n).verdict !== a.verdict) return refuse(t('Two different answers about card {n}. Which one counts?', { n: a.n }));
        answers.set(a.n, { ...a, words: w });
      }
      spent.push(wordKey(w));
    }
    if (!answers.size) return refuse(t('There is no answer to the feed in the owner\'s own message. Forwarded and pasted text does not count.'));
    // Nothing is awaited from here to the marks but the branches themselves.
    const heads = new Map(await Promise.all([...answers.keys()].map(async n => { const c = cards.find(x => x.n === n); return [n, await inspectBranch(c.item.project, null, c.item.result.branch)]; })));
    if (state().pack?.id !== pack.id || (state().words || []).some(k => spent.includes(k))) return refuse(t('The feed has just changed. Look at the cards again.'));
    patch({ words: [...(state().words || []), ...spent].slice(-USED), lastWordAt: now() });
    s.wordUses = Object.fromEntries(Object.entries({ ...(s.wordUses || {}), ...Object.fromEntries(spent.map(k => [k, [`feed:${pack.id}`]])) }).slice(-USED));
    save();
    const recorded = [];
    for (const { n, verdict, note, words: w } of [...answers.values()].sort((a, b) => a.n - b.n)) {
      const card = cards.find(c => c.n === n), x = store.read().items.find(i => i.id === card.id), head = heads.get(n);
      const say = (result, extra = {}) => recorded.push({ card: n, project: x.project, title: line(x.feed?.change || x.title, 100), result, ...extra });
      const asked = requestOf(x);
      if (asked && !lapsed(asked)) {
        // He changed his mind before confirming the list: that request is taken back and made again without this one.
        if (asked.status !== 'pending' || !['no', 'redo'].includes(verdict)) { say('already_in_the_request'); continue; }
        if (approvals.withdraw(asked.id, { status: 'cancelled', by: 'server', reason: t('The list has changed: one of the results is no longer in it.') }).changed) Object.assign(asked, { closed: true, cardDirty: true });
      }
      if (x.result.commit !== card.commit || (head?.head && head.head !== card.commit)) {
        if (head?.head && head.head !== x.result.commit) change(x.id, row => renew(row, head.head));
        if (verdict !== 'redo') { say('moved', { note: t('The branch has a new version: the answer was about the old one, the card comes back with the new one.') }); continue; }
      }
      if (verdict === 'yes' && !head?.head) { say('branch_unknown'); continue; }
      if (verdict === 'later') { patch({ pack: { ...state().pack, cards: state().pack.cards.map(c => c.id === x.id ? { ...c, later: true } : c) } }); say('later'); continue; }
      const mark = (outcome, status, review) => change(x.id, row => { row.status = status; row.review = { at: now(), status: review, ...(note ? { reason: note } : {}) }; markOutcome(row, outcome, { at: now(), reason: note, commit: card.commit }); });
      if (verdict === 'yes') { mark('accepted', 'done', 'accepted'); say('accepted'); }
      else if (verdict === 'no') { mark('discarded', 'blocked', 'rejected'); drop(x.id); say('discarded', note ? { reason: note } : {}); }
      else {
        const text = note || w.text;
        try {
          await toSession(x, `The owner watched your result (branch ${x.result.branch}, commit ${card.commit}) in the acceptance feed and sent it back. The owner's words, verbatim:\n"""\n${redact(text)}\n"""\nRedo it in this session on the same branch and commit. The words are about this result only and permit no push, merge or deploy.\n${showInstruction}`,
            { ownerDirected: true, replyTo: 'orchestrator' });
          mark('rework', 'blocked', 'rework');
          say('sent_back', note ? { remark: note } : { noRemark: true });
        } catch (error) { say('not_sent', { error: line(error?.message, 200) }); }
      }
    }
    const requests = await settle();
    return { recorded, open: packed().filter(waiting).map(c => c.n), ...(requests.length ? { requests } : {}) };
  }

  // ---------- one request for the list of the day ----------
  // Branches of one night take parts of each other: a yes to one may bring in pieces of what he refused or has not judged.
  async function carried(list) {
    const out = [];
    for (const y of rows().filter(x => x.feed && !settled(x) && x.review?.status !== 'accepted' && x.feed.none !== x.result?.commit)) {
      const versions = [...new Set([y.result?.commit, ...(y.outcomes || []).filter(o => o.status !== 'accepted').map(o => o.commit)])].filter(Boolean);
      const parts = [];
      for (const x of list) if (x.project === y.project && x.id !== y.id) {
        for (const other of versions) parts.push({ name: line(x.feed.change || x.title, 100), commits: await shared(x.project, x.result.commit, other) });
      }
      // The largest part first keeps its order, so the names shown are from it.
      const found = new Map(parts.sort((a, b) => b.commits.length - a.commits.length).flatMap(p => p.commits).map(c => [c.commit, c]));
      const inside = [...new Set(parts.filter(p => p.commits.length).map(p => p.name))];
      if (found.size) out.push({ in: inside, what: line(y.feed.change || y.title, 100), branch: y.result.branch, commits: [...found.values()] });
    }
    return out;
  }
  const along = x => t('\u00ab{what}\u00bb comes partly with {in}, commits: {count} ({names})', { what: html(x.what), in: x.in.map(name => `\u00ab${html(name)}\u00bb`).join(', '), count: x.commits.length,
    names: `${x.commits.slice(0, NAMED).map(c => html(line(redact(c.subject), 80))).join('; ')}${x.commits.length > NAMED ? '; \u2026' : ''}` });
  let settling = false;
  async function settle({ force = false } = {}) {
    if (settling || !on()) return [];
    settling = true;
    try {
      // A request that ran out unanswered comes back with the next feed, not at once: no reminders.
      const taken = () => rows().filter(x => x.status === 'done' && x.review?.status === 'accepted' && x.feed && !settled(x) && (force || requestOf(x)?.status !== 'expired'));
      if (!taken().length) return [];
      // Not while he is still answering.
      if (!force && packed().some(waiting) && now() - (state().lastWordAt || 0) < SETTLE) return [];
      if ((state().failedAt || 0) > now() - 10 * MINUTE) return [];
      const before = taken();
      await refresh();
      const gone = before.filter(x => !taken().some(y => y.id === x.id) && store.read().items.find(y => y.id === x.id)?.status === 'ready');
      if (gone.length) await Promise.resolve(send?.({ text: t('The branch moved after your yes, so the yes no longer counts. A new version will come to the feed: {list}', { list: gone.map(x => html(line(x.feed.change || x.title, 100))).join('; ') }) })).catch(() => {});
      const out = [];
      for (const project of new Set(taken().map(x => x.project))) {
        const list = taken().filter(x => x.project === project).slice(0, 8), commits = list.map(x => ({ branch: x.result.branch, commit: x.result.commit }));
        const agent = ['claude', ...agents()].find(a => agents().includes(a));
        const inside = await carried(list), unaccepted = inside.length;
        const names = list.map(x => line(x.feed.change || x.title, 100)), head = `${unaccepted ? `${t('⚠ Carries results you have not accepted: {count}.', { count: unaccepted })} ` : ''}${t('{project}: merge {count} accepted results into main', { project, count: list.length })}`;
        const room = Math.floor((230 - head.length) / list.length) - 2;
        const summary = `${head}: ${names.map(x => x.length > room ? `${x.slice(0, Math.max(1, room - 1)).replace(/[\uD800-\uDBFF]$/, '')}\u2026` : x).join('; ')}`;
        const text = `Merge into the main branch of ${project} exactly these commits, in this order:\n${commits.map((c, i) => `${i + 1}. ${c.branch} @ ${c.commit}`).join('\n')}\nIf a branch no longer stands at its commit, leave it out and report it. Resolve conflicts without dropping either side, run the checks of the project on the result. Do not push and do not deploy.${inside.length ? `\nThe owner was told that these commits also bring in parts of results that are not accepted:\n${inside.map(x => `${x.branch}: ${x.commits.length} commits, ${x.commits.slice(0, 12).map(c => c.commit.slice(0, 10)).join(' ')}${x.commits.length > 12 ? ' ...' : ''}`).join('\n')}` : ''}`;
        if (inside.length) await Promise.resolve(send?.({ text: t('⚠ What you accepted already carries parts of what you did not. The request would bring them into main too:\n{list}', { list: inside.slice(0, 8).map(along).join('\n') }) })).catch(() => {});
        try {
          const record = await approvals.request({ id: null, project, agent }, text, summary.slice(0, 240), { chain: ['orchestrator'], from: 'orchestrator', replyTo: 'orchestrator', automatic: true }, null, null, { commits });
          store.write(d => { for (const x of d.items) if (list.some(y => y.id === x.id)) x.feed = { ...x.feed, request: record.id }; });
          out.push({ id: record.id, project, count: list.length });
        } catch (error) {
          patch({ failedAt: now() });
          log({ event: 'orchestra.feed.request', project, error: line(error?.message, 200) });
        }
      }
      return out;
    } finally { settling = false; }
  }

  // ---------- time and settings ----------
  async function tick() {
    if (!on() || !send || busy) return;
    await settle();
    const next = nextTime(at(), tz(), now()), due = nextTime(at(), tz(), now() - LATE);
    if (next - now() <= PREPARE && state().prepared !== next) {
      patch({ prepared: next });
      await show({ filmFirst: true });
      return;
    }
    if (due > now() || state().lastDue === due) return;
    const tries = state().due === due ? state().tries || 0 : 0;
    if (tries >= TRIES) return void patch({ lastDue: due });
    patch({ due, tries: tries + 1 });
    await show();
    patch({ lastDue: due });
  }
  function configure({ at: time, projects, tz: zone, off = false } = {}) {
    if (off) { patch({ projects: [] }); return view(); }
    requireThat(time === undefined || validTime(time), t('Expected the time as HH:MM.'));
    requireThat(zone === undefined || validZone(zone), t('Expected a time zone such as Europe/Berlin.'));
    const keys = projects === undefined ? state().projects : [...new Set(projects)];
    requireThat(Array.isArray(keys) && keys.length && keys.length <= 20 && keys.every(k => visible(k)), t('Name the projects of the feed.'));
    patch({ at: time ? time.trim().padStart(5, '0') : at(), projects: keys, ...(zone ? { tz: zone } : {}) });
    // The hour that has just passed is not made up for.
    const due = nextTime(at(), tz(), now() - LATE);
    if (due <= now()) patch({ lastDue: due });
    return view();
  }
  function view() {
    if (!on()) return { on: false };
    const { ready, bare, apart } = sorted();
    return { on: true, at: at(), tz: tz(), projects: state().projects, ready: ready.length, noClip: bare.length, apart: apart.length,
      cards: packed().map(c => ({ card: c.n, project: c.item.project, title: line(c.item.feed?.change || c.item.title, 120), state: waiting(c) ? 'waiting' : c.later ? 'later' : c.item.result.commit !== c.commit ? 'new_version' : c.item.review?.status || c.item.status })) };
  }
  function statusLines() {
    const v = view(), usage = t('/orchestrator feed HH:MM project[,project] [Area/City] | show | off');
    if (!v.on) return [t('The acceptance feed is off.'), usage];
    return [t('🎬 The acceptance feed comes at {at} ({tz}). Projects: {projects}', { at: v.at, tz: v.tz, projects: v.projects.join(', ') }),
      t('Ready with a clip: {ready} · waiting for a clip: {bare} · decided separately: {apart}', { ready: v.ready, bare: v.noClip, apart: v.apart }), usage];
  }
  async function command(words) {
    const [sub, ...rest] = words;
    if (!sub || sub === 'status') return statusLines().join('\n');
    if (sub === 'off') { configure({ off: true }); return statusLines().join('\n'); }
    if (sub === 'show') { const out = await show(); return out.shown ? '' : nothing(out); }
    if (!validTime(sub) || rest.length > 2) return statusLines().at(-1);
    configure({ at: sub, ...(rest[0] ? { projects: rest[0].split(',').filter(Boolean) } : {}), ...(rest[1] ? { tz: rest[1] } : {}) });
    return statusLines().join('\n');
  }
  const nothing = out => [t('Nothing to show now.'), out.asked ? t('Sessions asked to film their results: {count}.', { count: out.asked }) : '', out.apart ? t('Not in the feed, they need a decision of their own: {count}.', { count: out.apart }) : ''].filter(Boolean).join(' ');
  async function tool(route, { op = 'status', at: time, projects } = {}) {
    if (op === 'status') return view();
    requireThat(ownTurn(route), t('This turn is not the owner\'s own message.'));
    if (op === 'decide') return decide(route);
    if (op === 'show') { const out = await show(); return { ...out, ...(out.shown ? {} : { text: nothing(out) }) }; }
    requireThat(['set', 'off'].includes(op) && !route.foreign, t('Pass op status, show, decide, set or off.'));
    return configure(op === 'off' ? { off: true } : { at: time, projects });
  }
  function promptLine() {
    if (!on()) return '';
    const cards = view().cards.filter(c => c.state === 'waiting');
    return t('Acceptance feed (orchestra_feed; CLI: action feed): when the owner asks for the feed, call op show; the cards come to the chat by themselves. When the owner\'s own message answers the cards ("the first three yes, redo the fourth: ...", "no, because ...", "next"), call op decide in the same turn: the server reads the owner\'s words itself, sends the remarks to the working sessions word for word and creates the one request at the end. If it returns ask, ask the owner exactly that in one short line and record nothing yourself. Never pass the remarks on yourself and do not remind the owner about cards.') +
      (cards.length ? `\n${t('Cards without an answer (data): {cards}', { cards: JSON.stringify(cards.map(c => ({ card: c.card, project: c.project, title: c.title }))) })}` : '');
  }
  return { on, covers, finished, show, decide, settle, tick, configure, view, command, tool, promptLine, refresh, discover };
}
