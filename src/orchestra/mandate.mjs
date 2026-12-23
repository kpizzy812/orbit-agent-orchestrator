// Two lifetimes of an orchestrator connection.
//
// `generation` is the term of one leader. It changes with every reconfiguration, the leader's provider included, and
// guards everything the leader or the owner decides within that term: leader turns, owner approvals, read-only scopes,
// digests, buttons. Those checks compare it exactly.
//
// `mandate` is the connection itself: this owner, this chat and topic, switched on. It survives a change of the leader's
// provider or account, so the work handed to workers goes on and reports to whoever leads now. Switching off, moving to
// another chat or topic, and leaving the private contour end it.
//
// The mandate only lets a worker task run, report and use the ordinary worker tools. It never validates an approval.
import { randomUUID } from 'node:crypto';
import { t } from '../i18n.mjs';

const KEEP = 8;

// States and tasks saved before the mandate existed carry the generation only: there it was both.
export const currentMandate = s => s?.mandate ?? s?.generation ?? null;
export const mandateOf = meta => meta?.mandate ?? meta?.generation ?? null;

// The exact term of the present leader.
export const sameTerm = (s, meta) => Boolean(meta?.generation && meta.generation === s?.generation);
// May this route or task still act? A leader route only within its own term, a worker within the mandate.
export const inForce = (s, meta) => sameTerm(s, meta) || Boolean(meta && !meta.leader && mandateOf(meta) && mandateOf(meta) === currentMandate(s));

function end(s, reason, at) {
  const id = currentMandate(s);
  if (id) s.mandateEnds = [...(s.mandateEnds || []).filter(x => x.id !== id), { id, reason, at }].slice(-KEEP);
}

// A new term; the mandate goes on unless `ended` says why it does not.
export function newTerm(s, { ended = null, at = Date.now() } = {}) {
  const kept = ended ? null : currentMandate(s);
  if (ended) end(s, ended, at);
  s.generation = randomUUID();
  s.mandate = kept || s.generation;
}
export function endMandate(s, reason, at = Date.now()) {
  end(s, reason, at);
  s.generation = null;
  s.mandate = null;
}

// Why a task that is no longer in force lost its mandate: a key of cancelReason().
export const endedBy = (s, meta) => (s?.mandateEnds || []).find(x => x.id === mandateOf(meta))?.reason || 'ended';

export function cancelReason(key) {
  return {
    off: t('the orchestrator was switched off after the task was delegated'),
    moved: t('the orchestrator was moved to another chat or topic after the task was delegated'),
    private: t('the orchestrator left the private mode in which the task was delegated'),
    ended: t('the orchestrator connection it was delegated in has ended'),
    approval: t('the owner approval for it is no longer valid; request a new one'),
    route: t('its session, agent or folder is no longer available'),
    topic: t('its topic was closed or deleted'),
    agent: t('its agent is not available'),
    media: t('its voice message or audio could not be used'),
    privacy: t('the privacy rules of the project do not allow it'),
    memory: t('the bot could not prepare it: memory read error'),
    stopped: t('it was stopped before it finished'),
    replaced: t('a newer message took over its session; the answer goes to the topic of that session'),
    unqueued: t('it was removed from the queue'),
    lost: t('it is neither running nor waiting any more, and no result came'),
  }[key] || String(key);
}
