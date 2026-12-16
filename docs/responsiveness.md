# Bot responsiveness: diagnosis and fixes

Measured with `node scripts/bench-responsiveness.mjs <bot-dir> <state.json>` (worker against a fake gateway,
423 KB production-sized state, fake `agy models` that blocks 2 s like the real CLI; local box, so Telegram RTT is excluded).

| Event | before (main) | after |
|---|---|---|
| Models menu with cold model cache — time to result | 2025 ms (event loop blocked) | 4 ms |
| Button ack after a 40-message burst | 476 ms | 176 ms |
| Nav button ack (`menu`, `status`, …) | ~0–2 ms | ~0–2 ms |
| Text message → first reply | 10 ms | 9 ms |

Micro-benchmarks: `saveState` (indent + write + rename of 421 KB) 6.9 ms p50 / 20 ms max, synchronous, 63 call sites
(agent streaming, queue changes, every callback) → now O(1) for the caller, one coalesced async write per 150 ms.
`registry.list()` 4.8 ms each (forks `which` for missing binaries) → cached 30 s.

## Blocking sources found and fixed
- `saveState`: full pretty-print + sync write + rename on every event → `state-store.mjs` (debounced, serialized, atomic,
  `flushSync` on process exit; approvals use write-through because the gateway reads them from disk).
- `agent.listModels` ran `agy models` / `codex debug models` with `execFileSync` (≈2 s, timeout 8 s) on every cache miss
  (every 5–10 min, on the menu click) → stale-while-revalidate with async `execFile`, prewarmed 20 s after start.
- `agyLoggedIn`, `codexLoggedIn`, `githubStatus`, `getDiffSummary` (4 sequential `execSync`, 5 s timeouts) → async.
- `findBinary`/`isClaudeConfigured` ran on every `registry.list()/get()` → 30 s TTL cache.
- `cleanupOldTmp` readdir+stat of the tmp dir on every file download → once per 10 min; downloads written async.
- `handleCallback`: ack is sent immediately for navigation buttons and within 120 ms for everything else
  (handlers that answer with toast text still answer themselves and cancel the timer).

## Forwarded voice / audio
Forwarded messages go through the batch (`describeBatchMessage`), which only downloaded the file and passed the raw `.oga`
path. Now they are transcribed (STT API when configured and the format fits, otherwise the same agent-based fallback used
for direct voice), concurrently per batch, and the orchestrator receives `[voice message, transcript: …]`. If transcription
fails, the old "listen to it: <path>" form is kept as a fallback.
