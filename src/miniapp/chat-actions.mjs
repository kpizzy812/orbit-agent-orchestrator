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

// Approvals (task requests and channel posts): the same records and the same decide() as the Telegram buttons.
export function approvalProvider({ approvals, decide, enabled = () => true }) {
  const label = {
    pending: t('Awaiting a decision'), approved: t('Confirmed'), queued: t('Confirmed, queued - it will start by itself when the folder is free'),
    rejected: t('Rejected'), failed: t('Not sent. Create a new request.'), expired: t('Expired'), cancelled: t('Cancelled'),
    publishing: t('Sending started, the status is being confirmed'), published: t('Published'),
  };
  function card(a) {
    const post = a.kind === 'post';
    const buttons = [];
    if (a.status === 'pending') {
      buttons.push({ id: 'yes', kind: 'decide', approve: true, style: 'primary', label: t('✅ Confirm') },
        { id: 'no', kind: 'decide', approve: false, style: 'danger', label: t('❌ Reject') });
    }
    if (!post && a.project) {
      buttons.push(a.target
        ? { id: 'session', kind: 'nav', style: 'plain', label: t('Open session'), nav: { type: 'session', project: a.project, agent: a.agent, conv: a.target } }
        : { id: 'project', kind: 'nav', style: 'plain', label: t('Open project'), nav: { type: 'project', project: a.project } });
    }
    if (post && a.publishedId && /^(?:@\w+|-100\d+)$/.test(String(a.channel))) {
      const channel = String(a.channel).startsWith('-100') ? `c/${String(a.channel).slice(4)}` : String(a.channel).slice(1);
      buttons.push({ id: 'result', kind: 'nav', style: 'plain', label: t('Open result'), nav: { type: 'url', url: `https://t.me/${channel}/${a.publishedId}` } });
    }
    const body = {
      kind: post ? 'post' : 'approval', status: a.status, title: label[a.status] || a.status,
      fields: post ? [] : [{ label: t('Project'), value: clip(a.project, 80) }, { label: t('Agent'), value: clip(a.agent, 40) }],
      summary: clip(a.summary, 240), detail: clip(a.text, 2400), error: a.error ? clip(a.error, 200) : '',
      expiresAt: a.status === 'pending' ? a.expiresAt : null,
    };
    // Any change to what is displayed (text, status, target) invalidates a decision made on the old view.
    return { id: `approval:${a.id}`, ...body, revision: sha([body.summary, body.detail, a.status, a.project, a.agent, a.target ?? null, a.channel ?? null]), buttons };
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
