import { createHash } from 'node:crypto';
import { t } from '../i18n.mjs';

// One mechanism for every interactive button shown in the Mini App chat (the analogue of inline keyboards).
// Providers describe cards with buttons; the client only ever sends back {card, button, revision}.
// What a button does is looked up here, on the server, from a freshly built card: a client cannot invent
// an action, and a button the card does not currently offer is refused.
//
// Button kinds:
//   decide - executed here through the same approval path as the Telegram buttons
//   nav    - a navigation hint for the client (open a session, a project or a link); changes nothing
const fail = (status, message) => Object.assign(new Error(message), { status });
const sha = value => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);
const clip = (value, max) => String(value ?? '').slice(0, max);

export function createChatActions({ providers }) {
  const all = () => providers.flatMap(p => p.cards());
  return {
    cards: () => ({ cards: all() }),
    async run({ card, button, revision } = {}) {
      if (typeof card !== 'string' || typeof button !== 'string') throw fail(400, 'card and button are required');
      const found = all().find(c => c.id === card);
      if (!found) throw fail(404, t('The request is unavailable.'));
      const choice = found.buttons.find(b => b.id === button);
      if (!choice || choice.kind !== 'decide') throw fail(400, t('The button is outdated. Open /orchestrator again.'));
      // The decision is bound to exactly what the owner saw.
      if (revision !== found.revision) throw fail(409, t('The request changed. Review it again.'));
      const provider = providers.find(p => p.owns(card));
      return { card: await provider.run(found, choice) };
    },
  };
}

// Approvals (tasks, channel posts and branch reviews): the same records and decide() as Telegram.
export function approvalProvider({ approvals, decide, enabled = () => true }) {
  const label = {
    pending: t('Awaiting a decision'), approved: t('Confirmed'), queued: t('Confirmed, queued - it will start by itself when the folder is free'),
    rejected: t('Rejected'), failed: t('Not sent. Create a new request.'), expired: t('Expired'), cancelled: t('Cancelled'),
    publishing: t('Sending started, the status is being confirmed'), published: t('Published'),
  };
  function card(a) {
    const post = a.kind === 'post';
    const batch = a.kind === 'review_batch';
    const buttons = [];
    if (a.status === 'pending') {
      buttons.push({ id: 'yes', kind: 'decide', approve: true, style: 'primary', label: batch ? t('✅ Approve review') : t('✅ Confirm') },
        { id: 'no', kind: 'decide', approve: false, style: 'danger', label: t('❌ Reject') });
    }
    if (!post && !batch && a.project) {
      buttons.push(a.target
        ? { id: 'session', kind: 'nav', style: 'plain', label: t('Open session'), nav: { type: 'session', project: a.project, agent: a.agent, conv: a.target } }
        : { id: 'project', kind: 'nav', style: 'plain', label: t('Open project'), nav: { type: 'project', project: a.project } });
    }
    if (post && a.publishedId && /^(?:@\w+|-100\d+)$/.test(String(a.channel))) {
      const channel = String(a.channel).startsWith('-100') ? `c/${String(a.channel).slice(4)}` : String(a.channel).slice(1);
      buttons.push({ id: 'result', kind: 'nav', style: 'plain', label: t('Open result'), nav: { type: 'url', url: `https://t.me/${channel}/${a.publishedId}` } });
    }
    const reviewLabel = batch && { reviewing:t('Recording the review decision'), approved:t('Review approved'), rejected:t('Review rejected'), failed:t('Review not recorded') };
    const body = {
      kind: batch ? 'review_batch' : post ? 'post' : 'approval', status: a.status, title: reviewLabel?.[a.status] || label[a.status] || a.status,
      fields: post || batch ? [] : [{ label: t('Project'), value: clip(a.project, 80) }, { label: t('Agent'), value: clip(a.agent, 40) }],
      summary: batch ? t('Ready branches: record a review decision only. No push, merge, or deployment.')
        : clip(a.summary, 240) + (post && (a.coverHash || a.photoId) ? ` · ${t('with photo')}` : ''),
      detail: batch ? a.items.map(item => t('Project: {project} · Branch: {branch}\nCommit: {commit}\nItem: {id} · Run: {runId}', item)).join('\n\n')
        : post ? String(a.text ?? '') : clip(a.text, 2400), // a post is longer than a task: the owner confirms all of it, so show all of it
      ...(batch ? { items: a.items } : {}),
      error: a.error ? clip(a.error, 200) : '', expiresAt: a.status === 'pending' ? a.expiresAt : null,
    };
    // Bind decisions to the exact text, target and, for review batches, manifest.
    const revision = sha([body.summary, body.detail, a.status, a.project, a.agent, a.target ?? null, a.channel ?? null, ...(post ? [a.format ?? null, a.coverHash ?? null] : []), ...(batch ? [body.items] : [])]);
    return { id: `approval:${a.id}`, ...body, revision, buttons };
  }
  const find = id => approvals.list().find(a => `approval:${a.id}` === id);
  return {
    owns: id => typeof id === 'string' && id.startsWith('approval:'),
    cards: () => (enabled() ? approvals.list().map(card) : []),
    async run(current, choice) {
      const record = find(current.id);
      if (!record) throw fail(404, t('The request is unavailable.'));
      const result = await decide(record.id, choice.approve === true);
      if (!result?.record) throw fail(404, t('The request is unavailable.'));
      return card(result.record);
    },
  };
}

// Proposals from reports: the same accept / dismiss as the Telegram buttons. Taking one makes a local backlog item
// runnable; it never approves a push, a deploy or a message to people.
export function proposalProvider({ list, accept, dismiss, describe, enabled = () => true }) {
  function card(x) {
    const p = describe(x);
    const body = { kind: 'proposal', status: 'pending', title: p.label, fields: [{ label: t('Project'), value: clip(x.project, 80) }],
      summary: p.title, detail: p.brief, advice: p.advice, error: '', expiresAt: null };
    return { id: `proposal:${x.id}`, ...body, revision: sha([body.summary, body.detail, x.triage]),
      buttons: x.triage === 'owner' ? [{ id: 'no', kind: 'decide', style: 'plain', label: t('✓ Close') }]
        : [{ id: 'yes', kind: 'decide', style: 'primary', label: t('✅ Take it') }, { id: 'no', kind: 'decide', style: 'plain', label: t('✖️ No') }] };
  }
  return {
    owns: id => typeof id === 'string' && id.startsWith('proposal:'),
    cards: () => (enabled() ? list().slice(0, 20).map(card) : []),
    async run(current, choice) {
      const id = current.id.slice('proposal:'.length), yes = choice.id === 'yes';
      try { (yes ? accept : dismiss)(id); } catch (error) { throw fail(409, error.message); }
      return { ...current, status: yes ? 'approved' : 'rejected', title: yes ? t('Taken into work') : t('Closed'), advice: '', detail: '', buttons: [] };
    },
  };
}
