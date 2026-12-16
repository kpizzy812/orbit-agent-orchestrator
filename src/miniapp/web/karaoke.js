// Karaoke progress for the reply that is being spoken. Pure logic, no DOM: the row view receives
// `row.karaoke({ pos, from, to })` (character offsets in the row text) or `row.karaoke(null)` to clear.
//
// Where the position comes from, best first:
//   1. exact word timings        -> words(seg, [{ at, from, to }])        (ms from the start of the phrase)
//   2. engine word boundaries    -> boundary(seg, charIndex)              (speechSynthesis `boundary` events)
//   2b. WebRTC phrase events     -> chunk(id, { ms, from, to, chars })    (the server says when a phrase starts and how long it is)
//   3. estimate                  -> characters / speed, from the real start, snapped to the real end
// The estimate learns: every finished phrase (or finished speaking phase over WebRTC) corrects chars-per-second.
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

export function createKaraoke({
  now = () => performance.now(),
  every = (fn, ms) => { const id = setInterval(fn, ms); return () => clearInterval(id); },
  later = (fn, ms) => setTimeout(fn, ms),
  cps = 14, tick = 50, linger = 700,
} = {}) {
  let speed = cps;                       // learned characters per second at rate 1
  let stopTicker = null;
  let local = null;                      // phrase being spoken by the local engine
  const clock = { sent: [], at: 0, paused: 0, pausedAt: 0, running: false }; // WebRTC: phrases handed to the server
  const planned = new Set();             // every phrase not yet finished
  const open = new Map();                // row -> number of unfinished phrases
  const clearing = new Map();            // row -> pending "clear" timer token
  let shown = new WeakMap();             // row -> last frame (skip repeated identical frames)

  const spokenLength = seg => Math.max(1, seg.len - seg.lead);
  const estimate = seg => spokenLength(seg) / (speed * seg.rate) * 1000;
  const span = seg => seg.to - seg.from;
  const place = (seg, fraction) => seg.from + clamp(fraction, 0, 1) * span(seg);

  function paint(seg, pos) {
    const frame = `${Math.round(pos)}|${seg.from}|${seg.to}`;
    if (shown.get(seg.row) === frame) return;
    shown.set(seg.row, frame);
    seg.row.karaoke?.({ pos, from: seg.from, to: seg.to });
  }
  function release(row) {
    const token = {};
    clearing.set(row, token);
    later(() => {
      if (clearing.get(row) !== token || open.get(row)) return;
      clearing.delete(row);
      shown.delete(row);
      row.karaoke?.(null);
    }, linger);
  }
  function opened(seg) { planned.add(seg); open.set(seg.row, (open.get(seg.row) || 0) + 1); clearing.delete(seg.row); }
  function closed(seg) {
    if (seg.closed) return;
    seg.closed = true;
    planned.delete(seg);
    const left = (open.get(seg.row) || 1) - 1;
    open.set(seg.row, left);
    paint(seg, seg.to);
    if (!left) release(seg.row);
  }
  function learn(chars, ms, rate) {
    if (chars < 8 || ms < 400) return;
    speed = clamp(speed * .5 + (chars / (ms / 1000) / rate) * .5, 6, 30);
  }

  function frame() {
    if (local && !local.closed) {
      const elapsed = now() - local.began;
      if (local.timings) {
        const hit = local.timings.findLast(w => w.at <= elapsed);
        if (hit) paint(local, hit.from);
      } else if (!local.exact) paint(local, place(local, Math.min(.97, elapsed / estimate(local))));
    }
    if (clock.running) {
      let elapsed = now() - clock.at - clock.paused - (clock.pausedAt ? now() - clock.pausedAt : 0), pos = 0;
      const head = clock.sent[0];
      if (head?.chunk) {
        const c = head.chunk, paused = clock.paused + (clock.pausedAt ? now() - clock.pausedAt : 0) - c.pause0;
        const done = clamp((now() - c.began - paused) / c.ms, 0, .97);
        const spoken = (c.f0 + (c.f1 - c.f0) * done) * head.len - head.lead;
        paint(head, place(head, spoken / spokenLength(head)));
      }
      for (const seg of head?.chunk ? [] : clock.sent) {
        const length = estimate(seg);
        if (elapsed >= length && seg !== clock.sent.at(-1)) { closed(seg); elapsed -= length; continue; }
        paint(seg, place(seg, Math.min(.97, elapsed / length)));
        break;
      }
    }
    if (!local && !clock.running) { stopTicker?.(); stopTicker = null; }
  }
  function ticking() { stopTicker ||= every(frame, tick); }

  function finishAll() {
    for (const seg of clock.sent) closed(seg);
    clock.sent = []; clock.running = false; clock.paused = clock.pausedAt = 0;
  }

  return {
    // A phrase of `row` ([from, to) in the row text) is queued; `len` is the spoken string, `lead` its announcement prefix.
    plan(row, from, to, { len = to - from, lead = 0, rate = 1 } = {}) {
      const seg = { row, from, to, len: Math.max(len, lead + 1), lead, rate, closed: false };
      opened(seg);
      return seg;
    },
    // Local engine.
    start(seg, rate = seg.rate) {
      if (!seg || seg.closed) return;
      seg.rate = rate;
      seg.began = now();
      local = seg;
      paint(seg, seg.from);
      ticking();
    },
    boundary(seg, charIndex) {
      if (!seg || seg.closed || seg !== local || !Number.isFinite(charIndex)) return;
      seg.exact = true;
      paint(seg, place(seg, (charIndex - seg.lead) / spokenLength(seg)));
    },
    words(seg, list) {
      if (!seg || seg.closed || !Array.isArray(list)) return;
      seg.timings = list.filter(w => Number.isFinite(w?.at) && Number.isFinite(w?.from)).sort((a, b) => a.at - b.at);
    },
    end(seg, completed = true) {
      if (!seg) return;
      if (seg === local) {
        if (completed && seg.began) learn(spokenLength(seg), now() - seg.began, seg.rate);
        local = null;
      }
      closed(seg);
    },
    // WebRTC: the server speaks the phrases in order; only the phase tells when audio really plays.
    sent(seg, rate = seg.rate, id) {
      if (!seg || seg.closed) return;
      seg.rate = rate;
      if (Number.isInteger(id)) seg.sid = id;
      clock.sent.push(seg);
      if (clock.running) ticking();
    },
    // WebRTC: the server reports the start of a phrase chunk. The phrase is exact, the words inside it stay estimated.
    chunk(id, { ms, from = 0, to = chars, chars = 1 } = {}) {
      const index = clock.sent.findIndex(seg => seg.sid === id);
      if (index < 0 || !(ms > 0) || !(chars > 0)) return;
      for (const old of clock.sent.splice(0, index)) closed(old); // earlier phrases are over
      const seg = clock.sent[0];
      if (!clock.running) { clock.running = true; clock.at = now(); clock.paused = clock.pausedAt = 0; }
      const f0 = clamp(from / chars, 0, 1), f1 = clamp(to / chars, f0, 1);
      seg.chunk = { began: now(), ms, f0, f1, pause0: clock.paused + (clock.pausedAt ? now() - clock.pausedAt : 0) };
      ticking();
    },
    phase(name) {
      if (name === 'speaking') {
        if (!clock.sent.length) return;
        if (!clock.running) { clock.running = true; clock.at = now(); clock.paused = clock.pausedAt = 0; }
        else if (clock.pausedAt) { clock.paused += now() - clock.pausedAt; clock.pausedAt = 0; }
        ticking();
      } else if (name === 'paused') {
        if (clock.running && !clock.pausedAt) clock.pausedAt = now();
      } else if (clock.running || clock.sent.length) {
        // The speaking phase is over: whatever was sent has been heard (or cut). Calibrate and clear.
        if (clock.running && name === 'listening') {
          const chars = clock.sent.reduce((sum, seg) => sum + spokenLength(seg), 0);
          learn(chars, now() - clock.at - clock.paused, clock.sent[0]?.rate || 1);
        }
        finishAll();
      }
    },
    // Interrupted or hung up: stop following, keep nothing highlighted.
    stop() {
      local = null;
      finishAll();
      for (const seg of [...planned]) closed(seg);
      stopTicker?.(); stopTicker = null;
    },
    forget(seg) { if (seg && !seg.closed) { closed(seg); } },
    get speed() { return speed; },
  };
}
