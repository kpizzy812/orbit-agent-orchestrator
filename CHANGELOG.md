# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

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
