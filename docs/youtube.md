# YouTube for agents

MCP tools of the bridge (`scripts/agent-bridge.mjs`) and the CLI `node src/agents/youtube.mjs`:

- `youtube_search(query, limit<=10)`: search through yt-dlp.
- `youtube_fetch(url, lang?, transcribe?)`: metadata and transcript (up to 60000 characters). Ready-made subtitles first (ru/en, including auto-generated), otherwise audio -> ffmpeg (10-minute chunks, opus 24k) -> STT. STT is Groq when `STT_API_KEY` is passed to the process explicitly (the bot strips it from agent environments), otherwise the agy agent listens to the chunks. Audio longer than 3 hours is not transcribed.
- `youtube_analyze(url, question?, frames 3-24)`: videos up to 45 minutes. ffmpeg extracts frames (768 px) and `codex exec -m gpt-6.3-astra -i frames...` reviews them together with the transcript. Like `generate_image`, it is available only when the Codex bridge is enabled. Model: `YT_ANALYZE_MODEL`.

Limits: one video link per call (playlists and channels are rejected), at most 2 concurrent jobs, audio download <=120 MB, video <=250 MB. Temporary files live in `$TMPDIR/agy-youtube-*`, are removed after every call, and leftovers older than an hour are cleaned on the next start.

## IP blocking
YouTube answers "Sign in to confirm you're not a bot" for data-center IPs (Hetzner). Search works without authentication; metadata and subtitles do not. You need one of:
- `YT_COOKIES_FILE`: path to a cookies.txt (Netscape format) from a logged-in browser, preferably a dedicated account; the file must have mode 600.
- `YT_PROXY`: URL of a residential proxy.
The variables are read by the process that runs the bridge. The bot does not pass them to agents yet: add them to the agent environment (`agentEnv`) or export them in the unit.

Install: `yt-dlp` in `~/.local/bin` (update with `yt-dlp -U`); `ffmpeg` and `node` are required (for YouTube's JS challenges).
