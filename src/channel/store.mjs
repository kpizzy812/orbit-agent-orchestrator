// Persistent state of the channel assistant: one small JSON file in the bot's data directory (mode 0600, atomic writes).
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';

export const DAY = 86_400_000;
export const TOPIC_DAYS = 30;           // a topic is not repeated for this long
const MAX_SEEN = 2500;
const MAX_CANDIDATES = 400;

export const defaults = () => ({
  version: 2,
  enabled: false,
  delivery: null,        // { chatId, threadId }: where cards and drafts go
  target: null,          // { id, hash, username, title }: the channel posts are published to (never guessed)
  footer: '',            // Telegram HTML appended to every post
  pollMinutes: 20,
  threshold: 7,          // relevance (0-10) at which a candidate becomes a card at once
  digestMin: 4,          // below the threshold but from here: goes into the periodic digest; lower is noise
  digestHours: 6,        // gap between digests
  lastDigestAt: 0,
  lastAlertAt: 0,        // when the last strong card went out (strong ones arriving within minutes are merged into one card)
  rateStats: null,       // { day, calls, items, failed, ms }: model usage of the current UTC day
  feedback: [],          // [{ at, v: 'pick' | 'skip', text, rel }] owner's verdicts: few-shot examples for the rating prompt
  sources: {},           // key -> { key, id, hash, username, title, folder, enabled, origin }
  folders: [],           // [{ title, keys: [] }] as last discovered
  ownChannels: [],       // channels in the folders where the account is an admin: candidates for the publishing target
  cursors: {},           // key -> last post id seen
  seen: [],              // [{ at, fp, ref }] every post looked at: duplicates are measured against it
  candidates: {},        // cid -> candidate
  published: [],         // [{ at, fp, url, preview }] topics already posted
  cardsAt: [],           // timestamps of recent cards (statistics only: there is no daily cap)
  pending: null,         // { kind: 'edit' | 'footer', cid?, chatId, threadId, at } next text from the owner
  lastPollAt: 0, lastError: '', discoveredAt: 0,
});

// v1 -> v2: the daily quota is gone. Candidates the quota let expire while their source post is still fresh get another chance
// (they are rated like new ones); everything still queued is rated on the next check.
export function migrate(state, now = Date.now) {
  if ((state.version || 1) >= 2) return state;
  delete state.dailyCards;
  const t = now();
  for (const c of Object.values(state.candidates || {})) {
    const posted = Date.parse(c.date);
    if (['expired', 'queued'].includes(c.status) && !c.skipReason && posted && t - posted < 24 * 3_600_000) { c.status = 'queued'; c.at = t; c.updatedAt = t; }
  }
  state.version = 2;
  return state;
}

export function createChannelStore(dir, { now = Date.now } = {}) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, 'state.json');
  let state = defaults();
  if (existsSync(file)) {
    try { state = { ...defaults(), ...JSON.parse(readFileSync(file, 'utf8')) }; }
    catch { renameSync(file, `${file}.corrupt-${now()}`); }
  }
  state = migrate(state, now);

  function save() {
    const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
    writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
    renameSync(tmp, file);
    try { chmodSync(file, 0o600); } catch { /* best effort */ }
  }

  function prune() {
    const t = now();
    state.seen = state.seen.filter((s) => t - s.at < TOPIC_DAYS * DAY).slice(-MAX_SEEN);
    state.published = state.published.filter((p) => t - p.at < TOPIC_DAYS * DAY);
    state.cardsAt = state.cardsAt.filter((x) => t - x < DAY);
    state.feedback = (state.feedback || []).slice(-60);
    const ids = Object.keys(state.candidates);
    for (const id of ids) {
      const c = state.candidates[id];
      const finished = ['published', 'scheduled', 'skipped', 'expired', 'noise', 'digested'].includes(c.status);
      if (t - (c.updatedAt || c.at) > (finished ? 3 : 14) * DAY) delete state.candidates[id];
    }
    const left = Object.entries(state.candidates).sort((a, b) => b[1].at - a[1].at).slice(MAX_CANDIDATES);
    for (const [id] of left) delete state.candidates[id];
  }

  const newId = () => randomBytes(4).toString('hex').slice(0, 6);   // short enough for callback_data
  return { get state() { return state; }, save, prune, newId, file };
}
