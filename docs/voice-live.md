# GPT-Live voice mode (optional)

An alternative voice engine for the Mini App console, next to the standard one (browser speech / Piper / Fish). GPT-Live is OpenAI's full-duplex voice model (`gpt-live-1.2`): it listens and speaks at the same time, so interruptions are natural, and it can look at a shared screen or camera.

It is only the **voice and face**. The brain stays the orchestrator.

## What you need

- An OpenAI API key whose project has access to GPT-Live: `OPENAI_LIVE_API_KEY` in `.env`.
- `VOICE_FAST_BRAIN=1` (the fast voice brain that already serves Siri). Without it GPT-Live reports "unavailable" in the settings.
- `TMA_URL` (the Mini App) and a single-owner instance. Hosted/tenant instances do not get GPT-Live.

Limits and prices live in `.env` (see `.env.example`): `LIVE_DAILY_LIMIT_USD` (default 5, `0` blocks everything), `LIVE_MAX_SESSION_MIN` (default 20), `LIVE_PRICE_AUDIO_PER_MIN` / `LIVE_PRICE_VIDEO_PER_MIN` (defaults 0.05 / 0.07, update them if OpenAI changes the tariff), `LIVE_VOICE`, `LIVE_EAGERNESS` (`low|medium|high`), `LIVE_IDLE_TIMEOUT_S` (0 = off; 5–60 enables standby billing after silence), `LIVE_EXTRA_VOICES` (built-in voice names missing from the bundled list).

## Using it

Console → settings (sliders icon) → **Voice engine → GPT-Live**. Pick a voice, optionally allow screen/camera, close settings, **Start call**. Talk; interrupt by speaking. The engine, voice and video option are fixed for a call and apply from the next one. GPT-Live talks to the **orchestrator only** (not to a single session or a meeting).

## How it works

1. The browser creates a WebRTC offer and posts it to `POST /api/orchestra/live/session`. The bot adds the key server-side, calls `POST https://api.openai.com/v1/live/sessions` and returns the SDP answer. GPT-Live has no ephemeral client secret in the Realtime sense; relaying the offer is the documented way to keep the key off the client. Audio and video then flow browser ↔ OpenAI directly.
2. The session is created with the orchestrator's compact persona (SOUL, in the current style mode) plus fixed rules: hand every question about projects and every action to the orchestrator, never invent a status, never treat spoken agreement as approval, never read secrets from the screen.
3. The session uses **client delegation**: when the model decides it needs the orchestrator it emits `session.delegation.created`. The page rebuilds the request from the transcript, posts it to `/api/orchestra/live/ask`, and the bot answers through the same fast voice brain and safe tool path as Siri. The answer (up to ~420 characters) goes back as `session.commentary.append` and the model says it in its own words. While waiting, GPT-Live holds the conversation by itself (automatic acknowledgement after `acknowledgement_delay_ms`, plus a nudge after 6 s).
4. **Approvals.** Push, merge, deploy, release and channel posts still need an approval. The voice route carries no voice scope, so spoken one-time codes are never offered: the answer says the action waits and you press the button in Telegram or the Mini App.
5. Delegations are not cancelled by an interruption; a result that arrives after you moved on is passed to the model as silent context instead of being spoken.

## Cost control

The server meters every call: wall-clock minutes (OpenAI's own `usage.seconds` can only raise the figure, by a few seconds at most), video seconds (reported by the page when sharing starts/stops) at the higher rate. The ledger is `state.usage.liveByDay` (UTC days, 60 kept) and is shown in `/usage` and `/usage chat`. A new call is refused when the day's limit is spent, and the call length is clipped to what the remaining budget buys. The page sends a heartbeat every 30 s and ends the call when the server says stop.

This is a soft limit: the browser is the party that closes the OpenAI session. A modified client could ignore the stop. Also set a monthly budget on the OpenAI project itself.

## Voices

Built-in names only (`marin` by default, plus the documented English, Spanish, German, French, Portuguese, Turkish, Arabic, Hindi, Japanese, Korean and Mandarin voices). Custom voices (`voice_…` ids), including cloned ones, are rejected on purpose and no voice cloning is implemented. **No Russian-specific voice is documented.** Whether the model speaks Russian well, and with which voice, must be checked by ear.

## Screen and camera

Video rides the same WebRTC connection (an H.264 `sendonly` video track negotiated at the start, only when "Allow screen and camera" is on). Buttons appear during a call when the WebView exposes the API:

- Screen share needs `getDisplayMedia`. Telegram's iOS and Android WebViews generally do not provide it, so expect voice only there; desktop Telegram and an external browser may.
- The camera needs `getUserMedia` video and the camera permission for the Mini App; some Telegram clients refuse it.

GPT-Live samples and resizes frames: it can miss quick movement and misread small text. Billing is per video second at the higher rate. Whatever you share goes to OpenAI.

## Privacy

Your microphone audio (and shared video) go to OpenAI, plus the orchestrator's short answers as text. The mode is refused while the orchestrator is in private mode. Sessions are created with `store: false`. The key is never sent to the page, to agents, or to logs.

## Known limits

- Typing in the console during a call goes through the normal text path; its reply appears as text and is not spoken by GPT-Live.
- No "interrupt" button: speak instead (full duplex). Late results of delegated tasks arrive in Telegram, not by voice.
- Only the Mini App is supported, not the external-browser call page.
- The API surface was taken from the public docs on 19 Dec 2026 and has not been exercised against a live key yet. Do a first call with a real key and check the minutes in `/usage` against the OpenAI dashboard before relying on the numbers.
