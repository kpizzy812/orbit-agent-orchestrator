// Which Claude account the orchestrator leader sits on. A CLI session stays on the account it started on, so moving
// the leader means starting a new leader session: the recent dialog goes into it through the usual context(), and the
// leader generation is kept (delegated tasks and approvals stay valid). `seat` counts the moves: a reply that was
// started before a move must not put its old session back.
import { t } from '../i18n.mjs';

// Text and background turns of the leader. Calls and forked turns keep their own session handling.
export const seatable = task => {
  const meta = task?.orchestra;
  return Boolean(meta?.leader && !meta.callLane && !meta.forkTurn && !meta.superseded);
};

export const sameSeat = (s, meta) => (meta?.seat || 0) === (s?.seat || 0);

// A leader task made ready for a fresh session. A turn that was already cut off by the limit gets its original
// request back, with a warning not to repeat what has been done.
export function reseatTask(task) {
  const next = { ...task, explicitConvId: null };
  if (task.orchestra?.forkTurn) { // decided anew at the next launch: a new session has nothing to fork from
    const { forkTurn: _fork, ...meta } = task.orchestra;
    next.orchestra = meta;
  }
  if (!task.quotaContinuation) return next;
  const originalPrompt = task.originalPrompt || task.prompt; // a second limit must not stack the warning
  return { ...next, quotaContinuation: false, resumeAfterRestart: false, originalPrompt,
    prompt: `${t('[The previous run of this request was cut off by the account limit. Check what was already done before repeating any action.]')}\n\n${originalPrompt}` };
}

export function createLeaderAccount({ pool, getOrchestra, save = () => {} }) {
  const current = () => {
    const s = getOrchestra();
    return (s.convId && pool.pinnedTo(s.convId)) || s.leaderSub || null;
  };
  return {
    current,
    list: () => {
      if (!pool.multi) return [];
      const id = current();
      const reserve = pool.reserveId?.();
      return [...pool.enabled, ...(reserve ? [pool.get(reserve)] : [])].map(x => ({ id: x.id, until: pool.exhaustedUntil(x.id) || null,
        current: x.id === id, ...(x.id === reserve ? { reserve: true } : {}) }));
    },
    // For acquire({ only }) of a new leader session: the chosen account while it is free.
    only() {
      const id = getOrchestra().leaderSub;
      return id && pool.usable(id) && !pool.exhaustedUntil(id) ? [id] : undefined;
    },
    // The reserve seats the leader only on the owner's choice: the caller says so.
    seat(id) {
      if (!pool.usable(id) && !(id && id === pool.reserveId?.())) return false;
      const s = getOrchestra();
      s.leaderSub = id;
      s.convId = null;
      s.seat = (s.seat || 0) + 1;
      save();
      return true;
    },
  };
}
