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

## Files sent together
Files forwarded without the author's name carry neither `forward_*` nor `media_group_id`, so the batch joins the owner's own
messages by arrival: `FILES_IDLE_MS` (1 s) after the last file. A comment arrives as a text just before the files (40-115 ms in
the journal), so a plain text waits `TEXT_HOLD_MS` (0.3 s) and then goes on its own if no file followed. Commands and voice
notes do not wait and send what was collected first. Before an exit the collected messages are put into the saved queue.

## Many parallel sessions: Telegram flood control (2026-12)

Measured with `node scripts/bench-latency.mjs --limit [--state copy-of-state.json]` (run as root: admin worker topology
against a mock gateway, 60 ms Telegram RTT, 8 fake agent sessions streaming tool calls in one forum group, the group
answering 429 `retry_after` above 20 messages a minute, the owner tapping every ~2.5 s, one action in four inside the group).
Numbers are worker-side (add the final RTT to Telegram), copy of a 1.5 MB production state.

| Under load (8 sessions) | before (main) p50 / p95 | after p50 / p95 |
|---|---|---|
| tap → ack (`answerCallbackQuery`) | 0 / 1 ms | 0 / 0 ms |
| tap → screen, private chat | 7868 / ≥10000 ms (8 of 18 never) | 61 / 121 ms |
| tap → screen, forum topic | 7538 / ≥10000 ms (3 of 6 never) | 61 / 97 ms |
| message/voice → first reply, private chat | 12824 / 13829 ms | 1 / 5 ms |
| message/voice → first reply, forum topic | 13025 / ≥20000 ms | 0 / 30 ms |
| 429 answers during the probe minute | 4891 of 5546 calls | 0 of 79 |

Idle numbers did not change (tap → screen ≈ 61–77 ms, first reply ≤ 13 ms).

### Root cause
1. **One 429 froze every chat.** `tg()` kept a single global `telegramBackoffUntil`: the forum group, flooded by status
   edits of the running sessions, got 429 `retry_after` 5–30 s, and every other call of the bot — the owner's private
   chat, menu edits, "typing", replies — waited behind it. Only `answerCallbackQuery` was exempt, so the spinner stopped
   but the screen changed seconds later. The retries then went out together and earned the next 429 (4891 of 5546 calls).
2. **No priority for the owner.** Every call competed for the same group budget: the owner's tap waited behind session
   status edits and progress messages.
3. Smaller: synchronous `git` (`branchName` for every session on the status screen and at every task start,
   `git worktree list` in `getCtxWorkdir`) and `execSync` of `tmux`/`free`/`df` on the status screen: 50–200 ms event-loop
   stalls with 8 sessions on this box, more on a loaded host (forking a large Node process).

The update path itself was not the bottleneck: updates are dispatched without awaiting each other, the ack is the first
thing a callback does, and state writes are debounced and async.

### Fixes
- Backoff after a 429 is per chat (`chat_id`, `'*'` for calls without a chat); a 429 on a chat action never blocks the chat.
- Owner interactions (`src/bot/ui-latency.mjs`): each update runs in an AsyncLocalStorage context; for 8 s every Telegram
  call it causes (screen edit, the first status message, typing, the reply) is `high` priority in the outgoing scheduler
  (`tg-scheduler.mjs`, from `orbit/tg-429-retry`). Background calls (normal/status) leave `LIMITS.reserve` = 6 group slots a
  minute free for it, re-check the budget after waiting, and the owner's "typing" does not spend the message budget.
- `branchName` reads `HEAD` from the filesystem (git fallback), `worktreeList` is cached under a fingerprint of the git
  worktree metadata (any add/remove/checkout invalidates it), the status screen is async and reads RAM/disk from the kernel.
- The gateway stamps when it pulled each update, so the worker's metric includes the gateway hop.

### Watching it in production
The worker logs one JSON line every 5 minutes when there was owner activity:
`{"event":"ui.latency","window_s":300,"ack":{n,p50,p95,max},"reply":{n,p50,p95,max},"slow":k,"loop_ms":{"p99","max"}}`
(`ack` = update → `answerCallbackQuery` done, `reply` = update → first visible call done, both include Telegram RTT),
and `{"event":"ui.slow",...}` immediately for any interaction slower than 1.5 s. `journalctl -u <gateway unit> | grep ui.`

### Taps taking minutes with many agents (live check, 2026-12-23)
Live process at the time: gateway + one admin worker on `main` (no scheduler, no `ui.*` metric), 3 active sessions in one
forum group, 5 queued, ~45 users' worth of other processes on the host.
- Worker event loop is **not** the cause: worker CPU 0.2 s over a 5 s sample (~4%), 71 s CPU in 31 h; state is 1.5 MB, a
  serialization is ~10 ms and debounced. Gateway journal: message → "sent to worker" in the same second.
- The old `tg()` logs nothing on 429, so the live journal cannot show it. Arithmetic: 3 sessions × status edit every 2 s
  + typing every 4.5 s ≈ 130 calls/min into one group; Telegram allows ~20 messages/min per group → permanent 429 with
  `retry_after` of tens to hundreds of seconds. The old code kept one global pause (≤180 s, up to 6 attempts) in front of
  *every* call except `answerCallbackQuery`, so the button stopped spinning but the result (screen edit, approval card,
  next message) arrived after the pause: minutes. This is the same root cause as above.
- Split: Telegram's per-group limit is the trigger (unavoidable); the minutes-long delay is ours (global pause, no
  priority for the owner, status edits every 2 s per session). Fixed by per-chat pause, owner priority + reserved budget,
  coalesced statuses.
- Added `src/gateway/callback-ack.mjs`: if the worker has not answered a tap within 500 ms (stalled loop, restart, crash),
  the gateway answers it, so the spinner never depends on worker load.
