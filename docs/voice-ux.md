# Voice UX in Telegram

Works for any user and any topic. It needs a speech engine: Fish (a key pasted in `/settings` → Voice, see [voice-setup.md](voice-setup.md), or `FISH_API_KEY` + `FISH_VOICE_ID`) and/or local Piper (`RTC_PYTHON`, `RTC_PIPER_DIR`, only with `TMA_URL` set). Without an engine the buttons do not appear.

## 🔊 Listen

Every agent or orchestrator reply carries a **🔊 Listen** button next to **📋 Copy**. A tap answers instantly ("Voicing…", the spinner stops), then the bot sends a real voice message (`sendVoice`, ogg/opus) into the same chat or topic as a reply to the text.

- The voice is the owner's choice (`/voice`), default Fish if configured, else the local Russian voice. Fish falls back to Piper when it is down.
- The text is cleaned first: no markup, code blocks, links or secret-looking tokens. Up to 6000 characters are voiced, cut at a sentence end (the user is told when a reply was shortened). Long text is spoken in chunks of at most 800 characters and joined into one voice message.
- The result is cached for an hour (32 replies, 24 MB), keyed by voice and text; a second tap, or two taps at once, never renders twice. At most 3 different renders run at the same time (otherwise "too many requests, try again").
- Sending goes through the Telegram rate scheduler (priority `high` inside an owner tap) and, for hosted users, through the gateway (`sendVoice` is allowed only into the user's own chat).
- Every render logs `voice.listen` with `chars`, `chunks`, `audioSec`, `synthMs`, `encodeMs`, `totalMs`.

## Voice → voice

`/voice` shows a small panel: voice choice and **Voice reply** for this chat or topic. Also `/voice reply on|off`, `/voice fish|street|dmitri|irina`. Off by default.

When on, a reply to the user's *voice message* is followed by the same reply as a voice message. The text is sent first and stays (code, links and numbers are unreadable by ear, and the user gets the answer with no synthesis delay); the voice is sent as a reply to it a few seconds later. Automatic or orchestrator-internal turns are never voiced.

## send_files

`.ogg`, `.oga` and `.opus` files that really contain Opus (checked in the bytes, not by name) are sent as a voice message bubble; any other audio, or an Ogg/Vorbis file, stays an attachment. If Telegram refuses the voice, the file is sent as a document, so nothing is lost.

## Measured latency

On the production server, Fish `s3-pro`, real key, 48 kHz mono, one run each, tap → voice message ready to upload (upload to Telegram is extra, about 0.2–0.5 s):

| Reply | Audio | Fish synthesis | Encode to opus | Total |
|---|---|---|---|---|
| 118 chars (1 sentence) | 7.6 s | 1.36 s | 0.16 s | **1.5 s** |
| 356 chars | 16 s | 1.91 s | 0.25 s | **2.2 s** |
| 1427 chars (2 chunks, 2 in parallel) | 88 s | 5.4 s | 1.07 s | **6.5 s** |
| Repeat tap (cache) | | | | **< 1 ms** |

The Piper fallback was not measured: the local Piper worker answered "unavailable" in this environment.

## Not done / limits

- The voice is picked per owner, not per user; hosted users without a speech engine do not get the button.
- No spoiler variant of the text under a voice reply: the text is left as an ordinary message.
