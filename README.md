# ORBIT — Agent Orchestrator

<p align="center"><img src="docs/assets/miniapp-demo.gif" width="240" alt="Mini App demo: agents at work across projects, an open chat with the plan and live progress, a branch switch, a new chat"></p>

**ORBIT: пульт для ИИ-агентов в телеграме. Кидаешь голосовое, они работают на твоём сервере.** [README на русском](docs/ru/README.md) · [Запустить за 5 минут](docs/ru/README.md#запустить-за-5-минут)

### [▶ Start in 5 minutes](#quick-start-self-hosted-5-minutes)

You need a Linux server, Node 22.13 or newer and a subscription to at least one agent: Claude Code, Codex, Gemini CLI or Antigravity. For voice messages, paste a free Groq key in the bot (Gemini CLI and Antigravity understand voice without it).

[![CI](https://github.com/kpizzy812/orbit-agent-orchestrator/actions/workflows/ci.yml/badge.svg)](https://github.com/kpizzy812/orbit-agent-orchestrator/actions/workflows/ci.yml)
![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)
![Node >= 22.13](https://img.shields.io/badge/node-%3E%3D22.13-339933.svg)
![Runtime dependencies: 0](https://img.shields.io/badge/runtime%20deps-0-brightgreen.svg)

**Orbit runs your AI coding agents on your own server and lets you drive them from Telegram.** Send a task from your phone, watch the agents work, get a card with the facts. Your code, git credentials and subscriptions stay on a machine you control.

## What it looks like

> 🎤 **You**, a voice message: *"In my-api, limit login attempts. Claude writes it, then Codex checks."*
>
> **Orbit:** Claude is on it. When it is done, Codex checks the branch.
>
> ⏳ **claude** · my-api · 2 min
>
> ⏳ **codex** · my-api · checking Claude's branch
>
> **Orbit:** Codex found a gap: the counter never resets. Sent back to Claude.
>
> 🟢 **Checked: tests passed** · my-api<br>
> 📝 Files changed: 3<br>
> 📦 Only on this machine, not pushed
>
> **[ 👌 Accept ]** **[ 📝 What changed ]**

<sub>An example, shortened. A second agent checks the first when you ask for it. The verdict comes from git and exit codes, not from the agent's words. *Accept* marks the result as seen: it pushes and deploys nothing, that takes a separate approval.</sub>

## Contents

- [Features](#features) · [How it works](#how-it-works) · [Quick start](#quick-start-self-hosted-5-minutes) · [Hosted mode](#hosted-mode-connect)
- [Requirements](#requirements) · [Configuration](#configuration) · [Security](#security) · [FAQ](#faq) · [Roadmap](#roadmap) · [Contributing](#contributing)

## Features

- **Four agents, one chat.** Claude Code (`claude`), OpenAI Codex (`codex`), Gemini CLI (`gemini`) and Antigravity (`agy`), each with its own login on your machine. Switch agent, model and reasoning effort from a menu.
- **Projects, branches and worktrees.** Pick a project, a branch or a fresh git worktree per task; `/diff` shows what changed.
- **Forum topics = parallel sessions.** In a Telegram forum group every topic is its own project/agent session; `/sync` creates a topic per project, `/bg` and `/parallel` run side tasks.
- **Now: one screen for every session.** `/now` (also `/inbox`, and the first tab of the Mini App) sorts all topics and projects by what needs you: approvals, questions an agent ended with, failures, then running work with its account, the queue with the reason of each wait, and unread results. Tap a row to jump to it or answer in place; pin the message in the private chat and it keeps itself up to date.
- **Agent questions as buttons.** When Claude Code asks a question or a permission, you get a card with buttons and the run waits for your tap; no answer means "not allowed".
- **Proof, not promises.** A coding task ends in a card built from git and exit codes: tests passed, partly checked, not checked, or the reply contradicts the facts, with *Fix it*, *What changed* and *Accept*.
- **Orchestrator with approvals.** The orchestrator is on by default: your first message in the private chat connects a lead agent (the default agent) and says how to turn it off (`/orchestrator off`; after that it stays off until `/orchestrator on`). The lead agent that delegates to other sessions, keeps goals, tasks and lessons in memory, sets timers and follow-ups. Opt in to [autonomy](docs/orbit-autonomy.md) for a prioritized backlog, decision forecasts and batched branch reviews. Pushes, deploys, channel posts and other outward actions still require separate approval.
- **Live streaming and steering.** Progress streams into the chat; `/steer` interrupts with a new instruction, `/stop` cancels, `/loop` keeps working towards a goal.
- **Forward anything.** Forward a batch of messages (logs, bug reports, screenshots, voice notes) and they become one task. So do several files sent together, with the comment next to them. Forwarded text is always treated as content, never as a command.
- **Files both ways.** Send photos, documents and voice; agents can send result files back (secrets such as `.env` and keys are refused).
- **Optional Mini App and voice.** A Telegram Mini App with chat, history and a voice mode (speech-to-text via an API of your choice, local Piper or Fish Audio TTS).
- **Voice in a minute.** Paste a free Groq key in `/settings` → Voice and the bot understands voice messages, no server access needed: [docs/voice-setup.md](docs/voice-setup.md).
- **Hosted mode.** Use someone else's bot while the orchestrator and agents run on *your* VPS through an outbound-only runner (`/connect`).
- **Small and auditable.** Plain Node.js, zero runtime npm dependencies, one process; state lives in `data/` and `.env`.

### Mini App

An optional Telegram Mini App shows every session across projects, live progress, branches and the orchestrator console with voice. It runs inside the bot process on `127.0.0.1` and accepts only signed Telegram `initData` from the owner.

<p align="center">
  <img src="docs/assets/miniapp-sessions.png" width="160" alt="Mini App: sessions across projects, two agents working now">
  <img src="docs/assets/miniapp-chat.png" width="160" alt="Mini App: a session chat with the agent's plan and live progress">
  <img src="docs/assets/miniapp-new-chat.png" width="160" alt="Mini App: new chat, pick an agent and a project">
  <img src="docs/assets/miniapp-orchestrator.png" width="160" alt="Mini App: the orchestrator console with voice and text">
</p>

<sub>The screenshots and the animation above use demo data: the projects, sessions and user are made up.</sub>

## How it works

```mermaid
flowchart LR
  you["You<br/>Telegram chat or Mini App"] <--> tg[(Telegram Bot API)]
  subgraph server["Your server (self-hosted)"]
    bot["Orbit bot · src/bot<br/>long polling, owner check"]
    tma["Mini App server · src/miniapp<br/>127.0.0.1, signed initData"]
    orch["Orchestrator · src/orchestra<br/>memory · timers · approvals · SOUL"]
    run["Agent runner · src/agents<br/>argument arrays, no shell"]
    cli["claude · codex · gemini · agy"]
    proj[("Your projects<br/>branches and git worktrees")]
    tmux["tmux sessions (optional)<br/>scripts/ag, notify-hook"]
    bot --- tma
    bot --> orch
    bot --> run
    orch -->|delegate| run
    run --> cli
    cli -.->|tools over a local token socket| orch
    cli --> proj
    tmux --> cli
  end
  tg <-->|outbound HTTPS| bot
  you -.->|Mini App over your HTTPS proxy| tma
```

The bot polls Telegram (no inbound port needed), checks that every update comes from the configured owner, and starts the agent CLI for the selected project with arguments only (no shell). Agent output is streamed back and rendered for Telegram. The orchestrator is the same agent machinery with a persona ([SOUL](docs/SOUL.default.md)), a memory store and tools exposed over a local, token-protected socket. The optional Mini App runs inside the bot process and listens on `127.0.0.1`; you publish it through your own TLS reverse proxy. You can also start an agent in tmux with `scripts/ag`, continue its chat from Telegram and get a push when it finishes.

Hosted mode moves only the Telegram side to a shared gateway. The orchestrator, the agents and your code stay on your machine:

```mermaid
flowchart LR
  tenant["You in Telegram"] <--> tg[(Telegram Bot API)]
  subgraph gw["Hosted gateway (operator) · src/hosted/runner-gateway.mjs"]
    bridge["Telegram bridge<br/>hosted-bridge.mjs<br/>/connect · /doctor · /disconnect"]
    hub["Runner hub<br/>runner-hub.mjs<br/>per-tenant inbox, jobs, tokens"]
    http["Runner HTTP API<br/>runner-http.mjs<br/>/v1/runner/* · /install.sh"]
    bridge <--> hub <--> http
  end
  subgraph vps["Your VPS"]
    runner["orbit-runner<br/>user systemd service, no open port"]
    app["Orchestrator<br/>same src/bot as self-hosted"]
    agents["claude · codex · gemini · agy<br/>your logins and subscriptions"]
    code[("Your projects")]
    runner <-->|IPC: updates in, Telegram calls out| app --> agents --> code
  end
  tg <-->|long polling| bridge
  runner ==>|"outbound HTTPS: poll · events · tg · heartbeat"| http
```

More detail: [docs/architecture.md](docs/architecture.md).

### Repository layout

```text
src/
  bot/          Telegram bot: commands, menus, streaming, forwarding, restart reports
  agents/       agent CLI registry (claude, codex, gemini, agy) and git worktrees
  orchestra/    orchestrator, approvals, scheduler, memory, SOUL
  voice/        voice mode, STT/TTS, WebRTC worker (Python, optional)
  gateway/      multi-user gateway, tenant isolation, network policy
  hosted/       hosted mode: runner hub, HTTP API, Telegram bridge
  miniapp/      Mini App HTTP server and web frontend
  vast/         optional open-model sessions on rented GPUs
  config.mjs    .env parsing and validation
runner/         orbit-runner: dependency-free outbound runner for hosted mode
scripts/        setup wizard, doctor, privacy lint, installers, helpers
deploy/         systemd units, Dockerfile, examples
docs/           architecture, advanced usage, security notes, default SOUL
test/           node:test suites (no network needed)
```

## Quick start (self-hosted, 5 minutes)

1. **Create a bot.** Talk to [@BotFather](https://t.me/BotFather), `/newbot`, copy the token. Get your numeric Telegram user ID (search Telegram for a "user info" bot; it is a number, not your @username).
2. **Install and sign in to at least one agent CLI** as the Linux user that will run Orbit (not root), e.g. `npm i -g @openai/codex && codex login` or Claude Code / Gemini CLI.
3. **Install Orbit:**

   ```bash
   git clone https://github.com/kpizzy812/orbit-agent-orchestrator orbit-agent-orchestrator && cd orbit-agent-orchestrator
   npm ci               # no runtime dependencies; this only validates the lockfile
   npm run setup        # asks for the token, your ID and the projects folder; writes .env (mode 0600)
   npm run doctor       # checks Node, agents and their logins, paths and permissions
   npm start
   ```

4. **Say hi.** Open a private chat with your bot and send `/setup`, then `/projects`. Anyone who is not `OWNER_ID` is ignored.
5. **Turn on voice messages** (optional). `/settings` → Voice, paste a free [Groq](https://console.groq.com/keys) key: [docs/voice-setup.md](docs/voice-setup.md).

Run it as a service: copy [`deploy/orbit-bot.service`](deploy/orbit-bot.service) to `~/.config/systemd/user/orbit.service`, adjust `WorkingDirectory`, then `systemctl --user enable --now orbit` (and `loginctl enable-linger $USER` so it survives logout).

Docker: `docker compose up -d` builds [`deploy/Dockerfile`](deploy/Dockerfile) and mounts `.env`, `data/` and a home directory for agent logins. No ports are published.

<!-- SCREENSHOT: npm run doctor output (docs/assets/doctor.png) -->

## Hosted mode (`/connect`)

Use a hosted Orbit bot but keep the orchestrator, agents, code and subscriptions on your own VPS:

1. Ask the operator for an invite (send `/start` to see your Telegram ID).
2. Send `/connect`: you get a one-time code (15 minutes, single use) and an install command. The message deletes itself when the code expires.
3. On your VPS, **as a regular user** with Node ≥ 22, read and run the installer:

   ```bash
   curl -fsSL https://<gateway>/install.sh -o install.sh && less install.sh
   ORBIT_ENROLL_CODE=<code> sh install.sh
   ```

   It installs `orbit-runner` as a user systemd service. Optional: set `ORBIT_RUNNER_SHA256` / `ORBIT_APP_SHA256` to pin the downloaded files.
4. `/doctor` in the bot (or `node ~/.local/share/orbit-runner/orbit-runner.mjs doctor`) shows whether the runner is online and which agents are signed in.
5. `/disconnect` revokes every runner of your account: the runner stops the orchestrator and agents, deletes its token and exits.

The runner only makes outbound HTTPS requests; it never listens on a port and no SSH keys are shared. Read the [threat model](docs/architecture.md#4-threat-model) before using someone else's gateway: **whoever controls the gateway can make your agents act on your VPS.** Self-host if that trust is not acceptable.

Running your own gateway: see [docs/architecture.md](docs/architecture.md#3-hosted-onboarding) (`node src/hosted/runner-gateway.mjs` behind a TLS reverse proxy).

## Requirements

| | Required | Notes |
|---|---|---|
| OS | Linux (systemd recommended) | macOS works for development |
| Node.js | ≥ 22.13 | CI runs on 22 and 24 |
| git | yes | projects, branches, worktrees |
| Agent CLI | at least one of `claude`, `codex`, `gemini`, `agy` | signed in as the service user |
| tmux | optional | attach to agent sessions from a terminal (`scripts/ag`) |
| Python 3.11+ | optional | only for voice (WebRTC/Piper) and Vast workers |
| Public HTTPS | optional | only for the Mini App and a hosted gateway |

## Configuration

Everything lives in `.env` (see the commented [`.env.example`](.env.example)); `npm run setup` writes the essentials for you.

| Variable | Meaning |
|---|---|
| `BOT_TOKEN` | token from @BotFather (required) |
| `OWNER_ID` | your numeric Telegram user ID; the only account the bot obeys (required) |
| `PROJECTS_DIR` | absolute path that contains your project folders |
| `DEFAULT_AGENT` | `codex`, `claude`, `gemini` or `agy` |
| `CLAUDE_EXTRA_ARGS`, `GEMINI_EXTRA_ARGS`, `CODEX_EXTRA_ARGS` | extra CLI flags, e.g. permission modes |
| `ORBIT_CODEX_CODE_MODEL_ONLY` | projects (comma-separated) where Codex gets its visual model only when you name it |
| `TMA_URL`, `TMA_HOST`, `TMA_PORT` | optional Mini App (binds `127.0.0.1` by default) |
| `ORBIT_UPDATE_CHECK` | `off` disables the update check (default: on) |
| `ORBIT_CLI_UPDATE` | Claude Code CLI: a native install is updated at service start (rolled back if the new version does not start); `notify` only tells you, `off` disables the check |
| `ORBIT_UPDATE_REPO` | `owner/name` of the repository to check for releases (default: upstream Orbit) |

**Update notices.** At start and once a day the bot reads the latest GitHub Release of the upstream repository and, if it is newer than your `package.json` version, sends you one Telegram message per version (what's new, link, how to update) and shows a banner in the Mini App. It is one anonymous `GET` to the public API: nothing about your installation is sent, failures are ignored. To update: `git pull --ff-only && npm ci`, then restart the service (or `docker compose up -d --build`). Turn it off with `ORBIT_UPDATE_CHECK=off`. Maintainers: [docs/releasing.md](docs/releasing.md).

Optional [Investment Core metrics](docs/core-metrics.md) give the orchestrator read-only project aggregates, anomaly alerts and a before/after record linked to feature decisions.

Advanced topics (forum topics, worktrees, multi-user gateway, Mini App, voice, Vast): [docs/advanced.md](docs/advanced.md). The orchestrator persona is a Markdown file: start from [docs/SOUL.default.md](docs/SOUL.default.md).

## Security

Orbit gives an AI agent a shell on your server, so read this section.

- **Single owner, deny by default.** The bot refuses to start without a valid `BOT_TOKEN` and `OWNER_ID`, and ignores every update (messages and button presses) from anyone else. Only messages and callback queries are processed.
- **Forwarded text is data.** Forwarded and inline-bot messages never run as commands.
- **Approvals.** Outward actions of the orchestrator (push, deploy, posting) need a fresh button press by the owner; approvals are single-use, expire and are bound to one task.
- **No shell interpolation.** Agents and git are started with argument arrays; branch and project names are validated; uploads are sanitized and stored `0600`; `send_files` stays inside `PROJECTS_DIR` and refuses secret-looking files.
- **Agent permissions are yours to choose.** Some defaults are permissive so agents can work unattended (for example Claude Code runs with `--dangerously-skip-permissions` unless you set `CLAUDE_EXTRA_ARGS`). Run Orbit as a dedicated non-root user, keep only the projects it needs in `PROJECTS_DIR`, and set the permission flags you want in `.env`; `npm run doctor` says when they are missing.
- **Network.** No inbound port is needed. The optional Mini App binds `127.0.0.1` and validates Telegram `initData` (HMAC, owner ID, expiry); put a TLS reverse proxy in front of it.
- **Multi-user gateway** is for a trusted team, not hostile users: [docs/tenant-security.md](docs/tenant-security.md).
- **Hosted mode** threat model: [docs/architecture.md](docs/architecture.md#4-threat-model).
- **Secrets** stay in `.env` and `data/` (git-ignored). `npm run privacy` and CI block tokens, IDs, hosts and paths in commits.

Found a vulnerability? Please report it privately: [SECURITY.md](SECURITY.md) (https://github.com/kpizzy812/orbit-agent-orchestrator/security/advisories/new). Bugs and ideas: [issues](https://github.com/kpizzy812/orbit-agent-orchestrator/issues).

## FAQ

**Does my code leave my server?** Only what the agent CLI itself sends to its model provider, exactly as when you run it in a terminal. Orbit sends chat messages to Telegram.

**Do I need API keys?** No. Orbit uses the agent CLIs you already signed in to (subscriptions or API keys, whatever the CLI supports).

**Can several people use one bot?** A self-hosted bot obeys exactly one `OWNER_ID`. For a small trusted team use the multi-user gateway ([docs/tenant-cli.md](docs/tenant-cli.md)); for strangers use hosted mode or separate VMs.

**Is it safe to forward messages from strangers?** Yes as far as Orbit is concerned: forwarded content is never parsed as a command. It does become part of the agent's prompt, so the usual prompt-injection caution applies; outward actions still need your approval.

**Can I translate the bot?** Russian is built in (`ORBIT_LANG=ru`). Every user-facing string goes through `t('English text')` (`src/i18n.mjs`). To add a language, drop a catalog into `src/locales/<lang>/` (an object that maps the English text to your translation) and set `ORBIT_LANG=<lang>`; see [CONTRIBUTING.md](CONTRIBUTING.md#translations).

**Can I add another agent CLI?** Yes, through `agents.custom.json` (see [docs/advanced.md](docs/advanced.md)) or a small adapter in `src/agents/agents.mjs`.

## Roadmap

- [ ] Community translations (catalog format is in place)
- [ ] Signed release bundles for the hosted runner (hash pinning exists today)
- [ ] Runner-side approval confirmation for hosted mode
- [ ] Mini App and voice for hosted tenants
- [ ] Per-project agent permission profiles
- [ ] Splitting `src/bot/bot.mjs` into smaller modules

## Contributing

Pull requests are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md) and the [Code of Conduct](CODE_OF_CONDUCT.md). Changes are listed in [CHANGELOG.md](CHANGELOG.md).

## License

[MIT](LICENSE)
