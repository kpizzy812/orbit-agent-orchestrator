import { sentenceEnd, speechText } from '../miniapp/web/speech.js';

export function turnEffort(agent, task, selected) {
  // Explicit delegation is per task, including native Codex without a topic effort menu.
  if (task.orchestra?.effort !== undefined) return task.orchestra.effort;
  if (!agent.supportsEffort) return null;
  if (task.orchestra?.voice && !task.orchestra.meeting &&
      (agent.id === 'agy' || agent.effortLevels?.includes('low'))) return 'low';
  return selected || null;
}

// Only stream spoken turns. Never forward tool calls, thinking or child sessions.
export function voiceTurn(task, publish, now = Date.now) {
  const meta = task.orchestra;
  if (!meta?.voice) return null;
  const target = meta.leader ? 'orchestrator' : meta.target;
  if (!target) return null;
  const turn = String(task.id);
  let last = -Infinity, partial = '', ended = false, firstSentence = false;
  function emit(value, done) {
    if (meta.superseded || ended) return;
    const throttled = !done && now() - last < 120;
    if (throttled && firstSentence) return;
    const text = speechText(value, {partial:!done, limit:3200});
    // Punctuation in a microphone summary or a fence must not spend the
    // first-sentence latency bypass before there is anything to speak.
    const boundary = sentenceEnd(text, done);
    if (throttled && !boundary) return;
    if (!done && !text) return;
    if (boundary) firstSentence = true;
    last = now();
    ended = done;
    publish({ target, turn, text, done, ...(meta.requestId ? {requestId:meta.requestId} : {}) });
  }
  return {
    // Claude emits both stream_event deltas and complete assistant blocks.
    delta(chunk, previous) {
      // Bound the source separately: a long discarded header can precede a short answer.
      if (partial.length < 64 * 1024) partial += chunk;
      emit(previous ? `${previous}\n${partial}` : partial, false);
    },
    block(text) { partial = ''; emit(text, false); },
    finish(text) { emit(text, true); },
  };
}

export const voiceTarget = meta => meta?.leader ? 'orchestrator' : meta?.target;

// Numbers only: queue wait is kept apart from generation. Playback happens on
// the client and is measured by rtc/latency.py.
export function voiceTiming(task, log, now = Date.now) {
  const startedAt = now(), queuedAt = Number.isFinite(task.queuedAt) ? task.queuedAt : startedAt;
  const tr = task.orchestra?.trace, num = v => Number.isFinite(v) ? v : null;
  let first = null;
  return event => {
    if (first === null && event.text) first = now();
    if (!event.done) return;
    const doneAt = now(), receivedAt = num(tr?.receivedAt);
    log({ event:'voice.timing', ...(task.id !== undefined ? {task:task.id} : {}), wait_ms:Math.max(0, startedAt - queuedAt),
      first_text_ms:first === null ? null : first - startedAt, generation_ms:doneAt - startedAt,
      ...(tr ? {
        stt_provider:tr.provider || null, stt_model:tr.model || null,
        stt_ms:receivedAt !== null && num(tr.sttEndAt) !== null ? tr.sttEndAt - receivedAt : null,
        stt_to_queue_ms:num(tr.sttEndAt) !== null ? Math.max(0, queuedAt - tr.sttEndAt) : null,
        total_ms:receivedAt !== null ? doneAt - receivedAt : null,
      } : {}),
      ...(task.orchestra?.merged ? {merged:task.orchestra.merged} : {}) });
  };
}
