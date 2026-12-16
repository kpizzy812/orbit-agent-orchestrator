// The live part of a Mini App transcript. A turn reaches data/logs/<conv>.jsonl only when it ends, so while an agent
// works (above all one started by the orchestrator) the chat would show nothing. This keeps the running turn in memory:
// the brief, the agent's intermediate messages and its reasoning. Entries are keyed by the job, because a new session
// has no conversation id until the CLI reports one. The final answer is still written to the jsonl log by the bot, and
// the overlay is dropped at that moment, so nothing is shown twice.
const MAX_ENTRIES = 400;
const MAX_TEXT = 20_000;
const MAX_THINKING = 8000;

export function createLiveTranscript({ now = () => new Date().toISOString() } = {}) {
  const jobs = new Map(); // jobId -> { conv, entries }

  const clip = (text, limit) => String(text ?? '').slice(0, limit);
  const room = (job) => {
    while (job.entries.length >= MAX_ENTRIES) {
      const drop = job.entries.findIndex((e) => e.role !== 'user');
      job.entries.splice(drop === -1 ? 0 : drop, 1);
    }
  };
  const push = (job, role, text) => { room(job); job.entries.push({ role, text, ts: now() }); };

  return {
    start(jobId, { conv = null, brief = '' } = {}) {
      const job = { conv, entries: [] };
      if (brief) push(job, 'user', clip(brief, MAX_TEXT));
      jobs.set(jobId, job);
    },
    bind(jobId, conv) {
      const job = jobs.get(jobId);
      if (job && conv) job.conv = conv;
    },
    /** A message of the agent. `append` continues the last message (the CLI streams deltas); otherwise it is a new message. */
    assistant(jobId, text, { append = false } = {}) {
      const job = jobs.get(jobId);
      if (!job) return;
      const last = job.entries.at(-1);
      if (append && last?.role === 'assistant') {
        last.text = clip(last.text + text, MAX_TEXT);
        last.ts = now();
        return;
      }
      const body = append ? String(text ?? '') : String(text ?? '').trim();
      if (body.trim()) push(job, 'assistant', clip(body, MAX_TEXT));
    },
    thinking(jobId, text) {
      const job = jobs.get(jobId);
      const body = String(text ?? '').trim();
      if (job && body) push(job, 'thinking', clip(body, MAX_THINKING));
    },
    finish(jobId) { jobs.delete(jobId); },
    /** Look a running turn up by job id, or by conversation id when the job is not known. */
    find({ jobId = null, conv = null } = {}) {
      if (jobId != null && jobs.has(jobId)) return { jobId, ...jobs.get(jobId) };
      if (!conv) return null;
      for (const [id, job] of jobs) if (job.conv === conv) return { jobId: id, ...job };
      return null;
    },
  };
}

/**
 * The logged entries followed by the running turn. The brief is skipped when the log already holds it: nothing but
 * the brief after the agent's last answer means this very turn is already recorded.
 */
export function mergeLive(logged, live) {
  if (!live?.entries.length) return logged;
  const tail = [];
  for (let i = logged.length - 1; i >= 0 && logged[i].role !== 'assistant'; i--) tail.push(logged[i].text);
  const extra = live.entries.filter((e) => !(e.role === 'user' && tail.includes(e.text)));
  return extra.length ? [...logged, ...extra.map((e) => ({ role: e.role, text: e.text, ts: e.ts }))] : logged;
}
