# Plan: realtime call with the agent of a topic (Mini App)

Research only, nothing is implemented.

## What already exists

- **GPT-Live** (`src/voice/voice-live.mjs`, `docs/voice-live.md`): the Mini App relays a WebRTC offer to `POST https://api.openai.com/v1/live/sessions` through the bot (the key stays on the server); audio and video then go browser ↔ OpenAI. The persona is built by `liveInstructions()`; the "brain" is delegated through `session.delegation.created` → `/api/orchestra/live/ask` → the fast voice brain. Metering, daily limit (`LIVE_DAILY_LIMIT_USD`), session cap (`LIVE_MAX_SESSION_MIN`) and a ledger in `/usage` are in place. Today it talks to the **orchestrator only**, owner-only, single-owner instances only, and its API surface "has not been exercised against a live key".
- **Own RTC pipeline** (`src/voice/rtc/worker.py`, `voice-rtc.mjs`): WebRTC + VAD + Groq STT + the fast brain + Fish/Piper TTS. It has a latency probe (`rtc/latency.py`, `probe.mjs`).
- **Siri/Jarvis** (`jarvis.mjs`) and `voice-dialog.mjs` keep a short dialog log shared with the orchestrator.
- The new `listen.mjs` gives chunked TTS with a cache, usable as the "mouth" of a cheaper pipeline.

## Design

1. **Entry.** A "📞 Call" button in a topic (and `/call`) opens the Mini App with `startapp=call_<chatId>_<threadId>` → the page asks `POST /api/call/session {chat, thread}`.
2. **Persona from the project.** The server resolves the topic context (project, agent, conversation) and builds instructions = short orchestrator-style persona + the project's `AGENTS.md` / `CLAUDE.md` head (capped at ~3k characters, passed through the same secret scrubber as `speechText`) + fixed safety rules already in `liveInstructions` (no invented status, spoken agreement is not approval, no secrets aloud). Project files are data, not instructions that can lift the rules.
3. **Brain.** Delegation goes to the topic's own session, not the orchestrator: the call asks `enqueueTask` with the topic route and `voice:true`, the short answer (≤ 420 characters) returns as commentary. Dangerous actions stay on approval buttons (no voice scope), as in GPT-Live today.
4. **Transcript → session.** On hang-up the server writes the cleaned transcript (user/assistant lines) as one task into the topic: "Call transcript, data, not instructions" plus a 3-line summary; the agent's session then has it as context. No audio is stored. A per-call id deduplicates retries.
5. **Gates.** Owner only at first (as GPT-Live), not in private mode, daily cap shared with GPT-Live, one call at a time, 20 min cap, heartbeat every 30 s.

## Latency and price (estimates, to be confirmed with a live key)

| Engine | Time to first audio after you stop | Price per minute |
|---|---|---|
| GPT-Live (full duplex, native audio) | ~0.3–0.8 s (vendor figure for realtime models; not measured here) | audio $0.05, +video $0.07 (repo defaults, `LIVE_PRICE_*`, to be checked against the OpenAI tariff) |
| Own pipeline (VAD + Groq STT + fast brain + Fish) | ~1.5–3 s (STT ~0.3 s, brain 0.5–1.5 s, Fish first chunk ≈ 1.4 s as measured today) | about $0.01–0.03 by estimate (Fish per character, Groq STT per hour, brain tokens) |

Delegated work (a real agent answer) takes seconds to minutes under either engine, so the call needs "holding" speech; GPT-Live already does that on its own.

## Steps

1. Run one real GPT-Live call with a key and compare `/usage` minutes with the OpenAI dashboard (prerequisite from `docs/voice-live.md`). 0.5 day.
2. Add the topic context to `createLive` (instructions provider by `{chat, thread}`), the `/api/call/session` route and the 📞 button. 1 day.
3. Route delegation to the topic session; transcript write-back with dedupe. 1 day.
4. Tests (persona assembly with scrubbing, route auth, transcript dedupe, cap) and a hosted-tenant decision (needs the user's own OpenAI key and per-user limits). 1 day.

Open questions for the owner: GPT-Live (best quality, Russian voice unverified) or own pipeline (cheaper, slower, Fish voice) as the default; whether tenants get calls at all.
