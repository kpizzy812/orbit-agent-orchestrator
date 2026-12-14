const MAX_CLIENTS = 8;
const MAX_TEXT = 64 * 1024;
const MAX_PENDING_BYTES = 512 * 1024;
const HEARTBEAT_MS = 15_000;

/** Live only: publishers supply the full text so far, including on done. */
export function createVoiceStream() {
  const clients = new Set();

  function subscribe(req, res, allowed = null) {
    if (clients.size >= MAX_CLIENTS) {
      res.writeHead(429, { 'cache-control': 'no-store', 'retry-after': '15' }).end();
      return;
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store, no-transform',
      'x-accel-buffering': 'no',
    });

    function close() {
      if (!clients.delete(send)) return;
      clearInterval(timer);
      req.off('aborted', close);
      res.off('close', close);
      res.off('error', close);
      if (!res.destroyed && !res.writableEnded) res.destroy();
    }

    function send(frame) {
      // A single snapshot can exceed the socket high-water mark. Bound the
      // total pending bytes instead of disconnecting on the first false write.
      if (res.destroyed || res.writableEnded ||
          res.writableLength + Buffer.byteLength(frame) > MAX_PENDING_BYTES) return close();
      try {
        res.write(frame);
      } catch {
        close();
      }
    }

    const timer = setInterval(() => send(': heartbeat\n\n'), HEARTBEAT_MS);
    timer.unref();
    send.allowed = allowed;
    clients.add(send);
    req.once('aborted', close);
    res.once('close', close);
    res.once('error', close);
    send(': connected\n\n');
  }

  function publish({ target, turn, text, requestId, done = false, waiting }) {
    if (!clients.size || typeof target !== 'string' || !target || target.length > 512 ||
        typeof turn !== 'string' || !turn || turn.length > 512 ||
        typeof text !== 'string' || typeof done !== 'boolean') return;
    if (text.length > MAX_TEXT) {
      const end = /[\uD800-\uDBFF]/.test(text[MAX_TEXT - 1]) ? MAX_TEXT - 1 : MAX_TEXT;
      text = text.slice(0, end);
    }
    const frame = `data: ${JSON.stringify({ target, turn, text, done, requestId, ...(waiting === true ? { waiting:true } : {}) })}\n\n`;
    for (const send of clients) if (!send.allowed || send.allowed({target, turn})) send(frame);
  }

  return { subscribe, publish };
}
