// A single live caller can supersede only its own conversational turns.
// Never cancel a CLI mid-tool, replay a started instruction or merge approvals.
export function createVoiceQueue({jobs, queue, persist, now = Date.now}) {
  const calls = new Map();
  function update(callId, target, seq, interrupt = false) {
    if (!callId || !target || !Number.isSafeInteger(seq) || seq < 1) return null;
    const key = JSON.stringify([callId,target]);
    const prev = calls.get(key);
    if (prev && (seq < prev.seq || (seq === prev.seq && (!interrupt || prev.interrupted)))) return false;
    const state = {seq, interrupted:interrupt, at:now(), fragments:[]};
    if (prev && state.at-prev.at < 8000) state.fragments.push(...prev.fragments);
    calls.delete(key);
    calls.set(key,state);
    if (calls.size > 128) calls.delete(calls.keys().next().value);
    const matches = t => {
      const m = t?.orchestra;
      return m?.voice && !m.automatic && !m.meeting && !m.ownerApproval && !m.from &&
        m.callId === callId && m.target === target && m.seq <= seq;
    };
    for (const [jobKey,job] of Object.entries(jobs())) {
      let changed = false;
      if (matches(job.active)) {
        job.active.orchestra.superseded = true;
        changed = true;
      }
      if (job.queued?.some(matches)) {
        const q = queue(jobKey);
        for (let i=0;i<q.length;) {
          const task = q[i];
          // Never fold stored file paths into a later utterance or drop a queued upload.
          if (task.attachments || !matches(task)) { i++; continue; }
          if (state.at-task.orchestra.receivedAt < 8000) state.fragments.push(task.prompt);
          q.splice(i,1);
          changed = true;
        }
      }
      if (changed) persist(jobKey);
    }
    if (interrupt && state.fragments.length) setTimeout(()=>{ state.fragments.length = 0; },8000).unref();
    return state;
  }
  return {
    interrupt:(call,target,seq)=>update(call,target,seq,true),
    prepare(call,target,seq,text) {
      const state = update(call,target,seq);
      if (state === false) return null;
      if (!state) return {text};
      const merged = [...state.fragments,text].join('\n');
      state.fragments.length = 0;
      return {text:merged.length <= 8000 ? merged : text, receivedAt:state.at};
    },
  };
}

// Owner turn = a message the owner wrote or said (voice or text) to the orchestrator or a session.
// Automatic reports, meetings, approvals and session-to-session traffic are not.
export function ownerTurn(x) {
  const m = x?.orchestra;
  return Boolean(m && (m.voice || m.leader) && !m.automatic && !m.meeting && !m.from && !m.ownerApproval &&
    !m.shortcutId && !x.quotaContinuation);
}

const MERGE_MAX = 8000;
const mergeable = (a, b) => ownerTurn(a) && ownerTurn(b) && a.orchestra.target && a.orchestra.target === b.orchestra.target &&
  a.jobKey === b.jobKey && Boolean(a.orchestra.voice) === Boolean(b.orchestra.voice) &&
  a.orchestra.callId === b.orchestra.callId && !a.audioPath && !b.audioPath && !a.telegramVoice && !b.telegramVoice && !a.attachments && !b.attachments &&
  typeof a.prompt === 'string' && typeof b.prompt === 'string';

// An owner turn goes ahead of queued automatic work, FIFO among owner turns. It never preempts the
// running task. Owner turns still waiting in the queue for the same lane are folded into the new one
// ("stream of thoughts": one turn answers the whole burst); returns the index and the merged count.
export function placeVoiceTask(queue, task, { onMerge } = {}) {
  if (!ownerTurn(task)) { queue.push(task); return queue.length - 1; }
  const folded = []; let firstAt = -1;
  for (let i = 0; i < queue.length;) {
    const prev = queue[i];
    if (mergeable(prev, task) && prev.prompt.length + task.prompt.length + 1 <= MERGE_MAX) { if (firstAt < 0) firstAt = i; folded.push(prev); queue.splice(i, 1); }
    else i++;
  }
  if (folded.length) {
    task.prompt = [...folded.map(x => x.prompt), task.prompt].join('\n');
    if (task.displayTitle) task.displayTitle = task.prompt.slice(0, 100);
    if (folded.some(x => x.foreign)) task.foreign = true; // forwarded text stays somebody else's words
    const said = [...folded, task].flatMap(x => x.ownerWords || []);
    if (said.length) task.ownerWords = said; // the owner's own words of the whole burst
    const called = [...folded, task].flatMap(x => x.orchestra.ownerWords || []);
    const first = folded.map(x => x.queuedAt).find(Number.isFinite);
    if (Number.isFinite(first)) task.queuedAt = first;
    const rcv = folded.map(x => x.orchestra.receivedAt).find(Number.isFinite);
    if (Number.isFinite(rcv)) task.orchestra = { ...task.orchestra, receivedAt: rcv };
    task.orchestra = { ...task.orchestra, merged: folded.length + (task.orchestra.merged || 0), mergedIds: folded.map(x => x.id), ...(called.length ? { ownerWords: called } : {}) };
    onMerge?.(task, folded);
  }
  // A folded turn keeps the place of the earliest fragment, so owner order is preserved.
  let at = firstAt >= 0 ? firstAt : queue.findIndex(x => !ownerTurn(x));
  if (at < 0) at = queue.length;
  queue.splice(at, 0, task);
  return at;
}
