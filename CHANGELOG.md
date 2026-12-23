# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Security
- Mini App: an unauthenticated request with a broken path could stop the bot; every request error now ends in an answer.
- Private contour: the open model could pass private text to a cloud agent through `ask_agent`, `generate_image` or `youtube_analyze` while cloud agents were switched off. Each call now asks the bot first. The guard for cloud agents also catches names with spaces, symlinks and searches started above a private folder, and the contractor refuses secret files named directly.
- `VAST_JAIL=1`: the sandbox shows only what the plan lists (`docs/vast-toolkit.md`), a forged `.git` file no longer opens another folder, and a guard that cannot start blocks the call.
- The bot's own git calls ignore commands planted in a repository's config, hooks and attributes.
- Credentials are cut from agent reports, orchestrator events, CLI errors and backlog entries, and the installation's own secrets from every Telegram message. Agent processes no longer inherit the tokens of the other Claude accounts.
- Links in channel posts: private and local addresses are refused after DNS and on every redirect, the download is capped, and a hostile page can no longer freeze the bot.
- Shared gateway: one stuck or misconfigured client no longer stops the others. The gateway image packs only public files. The `/connect` command keeps the enrollment code out of the process list.
- Userbot over HTTP: the token is checked before the body is read, and a silent client no longer blocks TLS connections. The open model cannot publish to a channel; that needs the owner's button.
- `web_fetch` never goes around configured proxies, and `yt-dlp` ignores config files of the project folder.
- `npm run doctor` warns when Claude or Gemini would run without permission checks.

### Changed
- Worktrees made by other tools are removed only with `ORBIT_FOREIGN_WORKTREE_SWEEP=1`; before, a missing setting meant yes.

### Fixed
- The `opus` and `sonnet` aliases point to Claude Opus 5.6 and Sonnet 5.6.
- A Claude Code CLI that falls behind no longer goes unnoticed: a daily version check sends the owner one message when a release brings new models or the CLI stays behind for over a week, and a native install is updated at service start, with rollback to the previous version if the new one does not start (`ORBIT_CLI_UPDATE=notify|off`).
- Files sent from Telegram (photos, voice messages, documents) could not be read by Claude outside bypass mode, because the bot's temporary folder is outside the working folder. Every Claude-framework run now passes a session-only `Read` rule for that folder in `--settings`; the user's own Claude config is not touched. The Vast jail and sandbox keep the folder readable and read-only.
- Worker metrics (`ui.latency`, `ui.slow`, `tg.rate`) are written to stderr, the only worker stream the gateway forwards to the journal; they were lost on stdout.

### Added
- Voice UX (`docs/voice-ux.md`): a **🔊 Listen** button under every reply sends it as a real Telegram voice message in the owner's chosen voice (Fish, Piper fallback; markup and code stripped, long text chunked, cached, tap answered at once); `/voice` panel with a per-chat **voice reply** mode (a voice message gets a voice answer after the text, off by default); `send_files` sends Opus `.ogg`/`.opus` as voice bubbles; the gateway allows `sendVoice` into the user's own chat. Plan for a realtime call with a topic's agent: `docs/specs/topic-voice-call.md`.
- GPT-Live voice engine for the Mini App console (`docs/voice-live.md`): OpenAI's full-duplex voice/video model as an alternative to the standard voice, chosen in the console settings. The bot relays the WebRTC offer so the key stays on the server; GPT-Live is only the voice and delegates questions and actions to the orchestrator through the fast voice brain (approvals stay on the buttons, no spoken codes); built-in voices only, optional screen/camera where the WebView allows it; minutes and cost are metered per day in `/usage` with `LIVE_DAILY_LIMIT_USD`. Off unless `OPENAI_LIVE_API_KEY` is set.
- Channel assistant (`/channel`, `docs/channel.md`): keeps an owner's personal Telegram channel by approval, never automatically. It reads source channels chosen from the owner's Telegram folders through the userbot, sends each fresh candidate as a card with a short summary and the link to the original post, rewrites the chosen ones in the author's voice (persona file, editable, no restart), offers *another variant* / *edit by text* / *schedule*, and publishes from the owner's account only after the *Publish* button, with an editable footer of links. Posts from different sources about the same story are shown once and a topic is not repeated for 30 days. The userbot gained `tg_folders`, `tg_feed` and a `tg_publish` tool that can post only to the channel allowed for that call (`TG_PUBLISH_CHATS`, never inherited). The author's voice is learned from the owner's own posts: forward or paste them after `/channel examples` and they join every rewrite. `CHANNEL_ASSISTANT=0` disables it.
- Subscription limit queue: a session cut off by "You've hit your 5-hour limit / weekly limit / Opus limit" (reset time with a time zone, am/pm, 24-hour, weekday or date; unreadable time counts as 5 hours plus a margin) is kept as the head of its queue and saved to disk with its session id, project, last task title and delivery chat. The owner gets one edited summary ("Claude limit until 16:20, N tasks on pause") instead of a message per session, and limit errors are no longer forwarded to the orchestrator one by one. After the reset (+90 s) a light Haiku probe checks the limit is gone, with 2/4/8/16/30 minute backoff, then sessions resume in the same conversation in waves of 5 with 15 minutes between waves (orchestrator first, then the owner's own tasks, then the rest). New Claude tasks that arrive during a limit wait in the same queue. The usage windows reported by the CLI (`rate_limit_event`) hold a wave back while the 5-hour window is above 90% full. `/limit` shows the state; `LIMIT_AUTORESUME=0` turns it off.
- Subscription usage accounting: every Claude run is written to a local ledger (`<data>/usage/ledger.jsonl`: tokens by class and model, cost, effort, project, session, task type, time and the window readings; no prompts or answers). From it the bot calibrates how much one dollar-equivalent of work moves the 5-hour and weekly windows per model family (non-negative regression on utilization growth, cache tokens weighted by fit, bootstrap interval, flagged as a draft while data is thin), builds cost profiles per task type (median and p80, resumes and delegated children included) and forecasts "this task is ~X% of the window, Y% left, fits / does not fit". `/usage` shows the windows, capacity, spend by project and task for 24 hours and a week, and the pace to the reset (the old token statistics moved to `/usage chat`). The orchestrator gets one line with the remaining windows and how many heavy tasks still fit, and every `delegate` result carries the forecast. `USAGE_PLAN=enforce` postpones background delegations that do not fit: the task is stored on disk with its project, agent, text and delivery route, and a real timer (the orchestrator scheduler, the same as `orchestra_schedule`) is set for the window reset plus 90 seconds; at the wake-up the bot re-forecasts, starts what fits in waves (the limit-queue wave size and pause, and never while the limit queue still has paused sessions) and re-arms the rest. A restart in the middle of the wait loses nothing, cancelling the timer cancels the task, and `/usage` and the orchestrator line list the postponed tasks with their wake time; `USAGE_PLAN=off` hides the forecast; `USAGE_LEDGER=0` stops the ledger.

### Changed
- Rebrand of visible names to ORBIT (`docs/rebrand-plan.md`, names in `src/brand.mjs`): the agent bridge MCP server is now `orbit` (tools `mcp__orbit__orchestra_*`; `ORBIT_MCP_NAME=agy-bot` restores the old name for a while), toolkit servers are `orbit-toolkit`/`orbit-browser`/`orbit-telegram`, new topic branches are `orbit/topic-<id>` and new installs keep worktrees in `~/.local/share/orbit/worktrees`. Operator settings are documented as `ORBIT_*` (for example `ORBIT_INVITER_ID`, `ORBIT_WORKTREES_DIR`, `ORBIT_SYNC_EXCLUDE`); the old `AGY_*` names keep working, and existing `agy/topic-*` branches and `~/.local/share/agy/worktrees` are still recognized. The Vast unit is found as `orbit-vast@` or, on older hosts, `agy-vast@` (`ORBIT_VAST_UNIT` overrides). "agy" now means only the Antigravity provider.

### Fixed
- The bot no longer freezes while many sessions run: a Telegram 429 in the busy forum group used to stop every outgoing call of the bot (the owner's private chat, menu screens, replies) for `retry_after` seconds. Backoff is per chat now, the owner's taps and messages go ahead of session status edits with a reserved share of the group budget, and the status screen and task start no longer run synchronous `git`/`tmux`/`df`. Under 8 parallel sessions tap → screen went from ~7.9 s p50 to ~60 ms, message → first reply from ~12.8 s to ~1 ms (`docs/responsiveness.md`, `scripts/bench-latency.mjs`). The worker logs `ui.latency` (p50/p95 of ack and first reply every 5 minutes) and `ui.slow` lines.

## [1.3.0] - 2026-12-16

### Added
- Update notices for self-hosted installs: daily and at-start check of the latest GitHub Release (anonymous, read-only), one Telegram message per version with changelog and update command, a Mini App banner; `ORBIT_UPDATE_CHECK=off` disables it, `ORBIT_UPDATE_REPO` points it at a fork. Release procedure: `docs/releasing.md`.
- Several Claude subscriptions (`CLAUDE_SUBSCRIPTIONS`, per-account `CLAUDE_CONFIG_DIR` or OAuth token): new sessions go to the least busy account (round-robin on a tie), a session stays on its account for resume, an account that hits its usage limit is skipped until the reset, and `/status` shows which session runs on which account. A single account works as before.
- First public release of Orbit: Telegram control of Claude Code, Codex, Gemini CLI and Antigravity on your own server.
- Orchestrator with memory (goals, tasks, lessons), timers, delegation across sessions and owner approvals for outward actions.
- Orchestrator runs independent tasks in parallel: a new task for a busy session starts a new session in its own git worktree instead of waiting in a queue. `send` with `continue:true` explicitly continues the same context (and queues); owner-approved operations and reply routes keep their session.
- Forum topics as parallel sessions, git branches and worktrees per task, forwarded-message batches.
- Optional Telegram Mini App with voice mode.
- Hosted mode: outbound-only `orbit-runner` with `/connect`, `/doctor`, `/disconnect`; optional hash pinning in the installer.
- Multi-user gateway for trusted teams with per-user Unix accounts and network policy.
- English codebase with a translation layer (`t()` catalogs in `src/locales/<lang>/`, `ORBIT_LANG`); Russian is included.
- Community files, CI (check, tests, privacy lint) and a public export tool.

### Changed
- Source moved from a flat layout into `src/<module>/`; entry points are `src/bot/bot.mjs` and `src/gateway/gateway.mjs`.

### Security
- Forwarded and inline-bot messages are never parsed as commands.
- Workers and runners cannot quote messages from other chats via `reply_parameters`.
- Mini App: malformed URLs no longer crash the process; link rendering cannot inject attributes; internal errors are not returned to clients.
- Runner HTTP API authenticates before reading request bodies; anonymous enrollment bodies are capped.
- Prompts starting with `-` cannot be parsed as agent CLI options.
- Runner refuses look-alike plaintext gateways and redirects; installer refuses root, keeps the enrollment code out of `argv`, hardens the systemd unit and supports hash pinning.
- `send_files` refuses `.env`, keys and other secret-looking files.
