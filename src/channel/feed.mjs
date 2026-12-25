// Read model of the channel assistant for the Mini App: candidates as a filtered, searchable, paged list.
// Pure functions over the store state; every action goes through channel.mjs (the same code as the topic buttons).
import { plainText, stripUrls } from './text.mjs';
import { cliTextFailure } from '../agents/cli-failure.mjs';

export const TABS = ['important', 'maybe', 'noise', 'drafts', 'published'];
const TAB_OF = {
  strong: 'important', carded: 'important',
  mid: 'maybe', digested: 'maybe', queued: 'maybe',
  noise: 'noise', skipped: 'noise', expired: 'noise',
  draft: 'drafts', drafting: 'drafts', publishing: 'drafts',
  published: 'published', scheduled: 'published',
};
export const tabOf = (c) => TAB_OF[c.status] || 'maybe';
const when = (c) => Date.parse(c.date) || c.at || 0;

function brief(c, publicUrl) {
  return {
    id: c.id, status: c.status, tab: tabOf(c), rel: c.rel ?? null, source: c.srcTitle || '', date: when(c),
    text: stripUrls(c.text || '').slice(0, 320), media: Boolean(c.hasMedia || c.hasPhoto), url: publicUrl(c), draft: Boolean(c.draft),
  };
}

export function feedList(S, publicUrl, { tab = 'important', q = '', offset = 0, limit = 20 } = {}) {
  const all = Object.values(S.candidates);
  const counts = Object.fromEntries(TABS.map((x) => [x, 0]));
  for (const c of all) counts[tabOf(c)]++;
  const needle = String(q || '').trim().toLowerCase().slice(0, 100);
  const rows = all.filter((c) => tabOf(c) === tab && (!needle || `${c.text} ${c.srcTitle}`.toLowerCase().includes(needle)))
    .sort((a, b) => when(b) - when(a) || b.at - a.at);
  const from = Math.max(0, Math.floor(Number(offset)) || 0);
  const size = Math.min(50, Math.max(1, Math.floor(Number(limit)) || 20));
  const items = rows.slice(from, from + size).map((c) => brief(c, publicUrl));
  return { tab, counts, total: rows.length, items, next: from + size < rows.length ? from + size : null };
}

export function feedPost(S, publicUrl, id) {
  let c = S.candidates[id];
  if (!c) return null;
  // A stored CLI service message is not shown as a draft (the next tick removes it).
  if (c.draft && cliTextFailure(plainText(c.draft.body))) c = { ...c, draft: null, status: 'carded' };
  return {
    ...brief(c, publicUrl), text: c.text || '', why: c.why || '', views: c.views || 0, links: (c.links || []).slice(0, 8),
    draft: c.draft ? { body: plainText(c.draft.body), n: c.draft.n, uncertain: Boolean(c.publishUncertain) } : null,
    publishedUrl: c.publishedUrl || '', canPublish: Boolean(S.target),
    // the actions the topic buttons offer in this state
    actions: actionsFor(c),
  };
}

export function actionsFor(c) {
  switch (c.status) {
    case 'draft': return ['pub', 'alt', 'rw', 'cx'];
    case 'queued': case 'strong': case 'mid': case 'carded': case 'digested': case 'noise': return ['tr', 'rw', 'sk'];
    case 'skipped': case 'expired': return ['tr', 'rw'];
    default: return [];
  }
}
