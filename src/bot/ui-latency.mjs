// How fast the bot visibly reacts to the owner. Every incoming update opens an "interaction" (AsyncLocalStorage):
// Telegram calls made while handling it, within INTERACTIVE_WINDOW_MS, go first in the outgoing scheduler, and the
// first completed call is the moment the owner sees a reaction. The meter logs one ui.latency line per window
// (p50/p95/max of tap->ack and update->first visible reply, plus event-loop delay) and every slow interaction at once,
// so a regression shows in the journal without a profiler.
import { AsyncLocalStorage } from 'node:async_hooks';
import { monitorEventLoopDelay } from 'node:perf_hooks';

export const INTERACTIVE_WINDOW_MS = 8000;
export const SLOW_MS = 1500;

const interactions = new AsyncLocalStorage();

// at: when the update reached this process (or the gateway, if it stamped one). kind: 'callback' | 'message'.
export function runInteraction({ kind, at = Date.now(), chatId = null }, fn) {
  return interactions.run({ kind, at, chatId, firstAt: 0, ackAt: 0 }, fn);
}

// The live interaction, only while its window is open (a timer created by a handler keeps the store forever).
export function currentInteraction(now = Date.now()) {
  const store = interactions.getStore();
  return store && now - store.at < INTERACTIVE_WINDOW_MS ? store : null;
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
}
// Worker stdout is ignored by the gateway; only stderr reaches the journal ("[worker <id>] ..."),
// so metric entries must go to stderr.
export function metricSink(write = (line) => process.stderr.write(line)) {
  return (entry) => write(`${JSON.stringify(entry)}\n`);
}

export function summarize(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return { n: sorted.length, p50: Math.round(percentile(sorted, 50)), p95: Math.round(percentile(sorted, 95)), max: Math.round(sorted.at(-1) || 0) };
}

export function createLatencyMeter({ log = () => {}, now = Date.now, everyMs = 300_000, slowMs = SLOW_MS, loopMonitor = true, setTimer = setInterval } = {}) {
  let samples = { ack: [], reply: [] };
  let slow = 0;
  const loop = loopMonitor ? monitorEventLoopDelay({ resolution: 20 }) : null;
  loop?.enable();

  // Called after a Telegram call made inside an interaction has completed (ok or not).
  function completed(method, ok) {
    const store = interactions.getStore();
    if (!store) return;
    const t = now();
    const dt = t - store.at;
    if (dt > INTERACTIVE_WINDOW_MS * 4) return;
    if (method === 'answerCallbackQuery') {
      if (store.ackAt) return;
      store.ackAt = t;
      samples.ack.push(dt);
      if (dt >= slowMs) { slow++; log({ event: 'ui.slow', stage: 'ack', kind: store.kind, ms: dt }); }
      return;
    }
    if (store.firstAt || !ok || method === 'getFile' || method === 'downloadFile') return;
    store.firstAt = t;
    samples.reply.push(dt);
    if (dt >= slowMs) { slow++; log({ event: 'ui.slow', stage: 'reply', kind: store.kind, method, ms: dt }); }
  }

  function flush() {
    const { ack, reply } = samples;
    samples = { ack: [], reply: [] };
    const lag = loop ? { p99: Math.round(loop.percentile(99) / 1e6), max: Math.round(loop.max / 1e6) } : undefined;
    loop?.reset();
    if (!ack.length && !reply.length) return null;
    const entry = { event: 'ui.latency', window_s: Math.round(everyMs / 1000), ack: summarize(ack), reply: summarize(reply), slow, ...(lag ? { loop_ms: lag } : {}) };
    slow = 0;
    log(entry);
    return entry;
  }

  const timer = everyMs > 0 ? setTimer(flush, everyMs) : null;
  timer?.unref?.();
  return { completed, flush, stop: () => { if (timer) clearInterval(timer); loop?.disable(); } };
}
