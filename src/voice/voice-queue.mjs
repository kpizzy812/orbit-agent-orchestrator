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
          if (!matches(task)) { i++; continue; }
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

// A live owner turn goes ahead of queued text and background work, FIFO among
// live turns. It never preempts the task that is already running.
export function placeVoiceTask(queue, task) {
  const m = task?.orchestra;
  const live = x => x?.orchestra?.voice && !x.orchestra.automatic && !x.orchestra.meeting && !x.orchestra.from;
  if (!live(task)) { queue.push(task); return queue.length - 1; }
  let at = queue.findIndex(x => !live(x));
  if (at < 0) at = queue.length;
  queue.splice(at, 0, task);
  return at;
}
