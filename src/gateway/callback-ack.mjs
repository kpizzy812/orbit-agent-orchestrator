// Safety net for button spinners: the worker answers a tap itself within ~120 ms, but a worker that is stalled
// (event loop busy, restarting, crashed) would leave the button spinning until Telegram expires the query.
// The gateway therefore answers any tap the worker has not answered within `delayMs` with an empty answer.
// A toast text that arrives later is lost; that only happens when the worker was already late.
export function createAckGuard({ send, delayMs = 500, setTimer = setTimeout, clearTimer = clearTimeout, onLate = () => {} }) {
  const waiting = new Map();
  return {
    // Call when a callback_query is handed to the worker.
    expect(id) {
      if (!id || waiting.has(id)) return;
      const timer = setTimer(() => {
        waiting.delete(id);
        onLate(id);
        Promise.resolve().then(() => send(id)).catch(() => {});
      }, delayMs);
      timer.unref?.();
      waiting.set(id, timer);
    },
    // Call when the worker asks the gateway to answer this query.
    answered(id) {
      const timer = waiting.get(id);
      if (timer === undefined) return;
      clearTimer(timer);
      waiting.delete(id);
    },
    get size() { return waiting.size; },
  };
}
