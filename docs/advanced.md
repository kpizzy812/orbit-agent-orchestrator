# Orbit: advanced features

[Quick start](../README.md) · Paths in commands are relative to the repository root.

## Supported agents
Switch in one tap with `/agent` (or `ag -a <agent>` in the terminal):
- **Antigravity (`agy`)**: text, voice messages (native), images, files, model and effort selection, and picking up chats and history from `tmux`/your computer
- **Claude Code (`claude`)**: text, images, voice messages (transcribed with a Groq key from `/settings` → Voice, or via `agy`/`gemini`), model selection
- **Codex CLI (`codex`)**: text, images (`--image`), voice messages (transcribed with a Groq key from `/settings` → Voice, or via `agy`/`gemini`), model selection
- **Codex via the Claude Code MCP bridge**: a separate experimental feature. It is off for new users and becomes available only after Claude Code is set up and signed in and the risks are confirmed in a private chat: `/agent` → "Codex in Claude Code". Claude may pass Codex requests and project data to another service, separate charges may apply, and image generation writes PNG files. A trusted root administrator keeps the previous "on" state when Claude Code is configured. Choosing `/agent codex` directly does not depend on this switch.
- **Gemini CLI (`gemini`)**: text, voice messages (native), images, files, model selection
- **Any custom CLI**: through the optional `agents.custom.json` file

## Features
- **Personal mode:** access only for `OWNER_ID` (a group is also supported, but its members can see the replies). **Shared mode:** access only for the listed Telegram IDs, each with a separate Linux user and a private chat.
- **Parallel work and Topics (Forum; personal mode only):**
  - Create a private group with Topics enabled, add the bot as an admin with the "Manage topics" right, and send `/sync`. The bot creates a separate topic for each project.
  - Each topic keeps its own project, agent, model and chat. Tasks in different topics (and in different projects in the private chat) run **in parallel**.
  - **Hybrid parallel work on a single project:**
    - A quick parallel run right in the same topic: the **`🔀 Parallel here`** button (while the agent is busy) or the **`/bg <task>`** command. Each session has its own live status and a `#xxxx` tag, and you can continue it with a plain **Reply** to the agent's answer.
    - A longer, separate branch: the **`⚡ Temporary topic`** button (or `/parallel`). At the bottom of replies and in the menu there are **`🔒 Close topic`** and **`🗑 Delete topic`** buttons (`/close`, `/deltopic`); the conversation history stays available in `/chats` and `/history`.
  - If two parallel tasks run in the same folder, the bot warns the user and reminds the agent to use a separate `git worktree`.
- **📍 Now (`/now`, also `/inbox`):** every session on one screen, sorted by what needs you.
  - 🔴 *Needs you*: approvals, open questions and permission requests of the CLI, replies that end with a question, failed runs, limit pauses that wait for a button. 🟢 *Working*: running sessions with their age, account and queue. ⏳ *In the queue*: tasks that have not started, each with the reason (account limit and its reset, a heavy task ahead, too little limit left, low disk space, the previous task of the same chat). ⏸ *Paused by a limit*: they continue by themselves. 📬 *New results*: replies you have not reacted to yet.
  - A numbered button opens the row: in the same chat it quotes the original answer, and a reply to that card continues the session; for a forum topic it gives a link to the exact message. A row closes when you write to its session, open a result, or press *Done* / *Mark results as read*. Telegram does not tell bots what you have read.
  - In the private chat the latest *Now* message edits itself (at most every 20 seconds, only on a change), so you can pin it. A group shows only its own sessions and is refreshed by the button.
  - Tasks delegated by the orchestrator appear under *Working*; their results go to the orchestrator, not to this screen. Rows are kept for three days.
  - Mini App: the *Sessions* tab groups chats by project, running ones on top. Chats older than 5 days, repeats and everything past the 8 latest of a project are behind *Archive*; the search covers the archive too.
- **❓ Agent questions and permissions as buttons (Claude Code and other agents on its framework):** when the CLI itself asks something, the bot shows a card in the same chat and the run waits.
  - A question shows its options as buttons (several can be chosen when the agent allows it), or reply to the card with your own words. A permission request shows the exact command: *Allow once*, *Until the task ends* (only the rules listed on the card, nothing is saved to settings) or *Deny*; a reply denies it and tells the agent what to do instead.
  - No answer within 60 minutes, a restart or a failed delivery means "not allowed". Only the owner can answer, once. Open cards are at the top of `/now`.
  - Background, delegated, voice and `/loop` runs do not ask. These buttons are not an approval of a push or deploy: those are confirmed separately. Codex, Gemini CLI and Antigravity send no such requests in the mode the bot uses.
- **🧾 Proof card:** a task that changed files or ran checks ends in a card with facts collected by the bot, not by the agent ([details](specs/proof-card.md)).
  - 🟢 tests passed (the bot saw exit code 0 and nothing was edited after it), 🟡 partly checked, ⚪ not checked, 🔴 a check failed or the reply contradicts the facts. Below: changed files, checks with exit codes, the commit and whether it was pushed, what nobody checked and what is needed from you.
  - *Fix it* / *Run the checks* sends a follow-up to the same session, *What changed* shows the patch, *Accept* only marks the result as seen: it never pushes, merges or deploys.
  - The bot's rules ask agents not to cut test output with `| tail` or `| head`: a pipe hides the exit code, and such a run is 🟡 at most.
- **📖 Session history (`/history`):** paged view of `👤 You` / `🤖 Agent` messages (including chats started on your computer in `tmux`), plus an export of the full history to a `.md` file
- **⚡ Interrupt on the fly:** the `⚡ Interrupt now` button (or `/steer <text>` / `>> <text>`) interrupts the current step and immediately sends a new instruction to the same chat
- **🎛 Model and effort selection (`/model`):** a live list of models from `agy models` plus presets for `claude`/`codex`/`gemini`
- **🔗 Shared chats with `tmux`/your computer (`/chats`):** reads the Antigravity CLI `conversation_summaries.db` database
- **📝 `/diff` and `!command`:** instant `git status`/`git diff` (and a `.diff` file export), plus bash commands such as `!git log -5` that spend no tokens
- **📊 `/usage`:** token statistics (input / output / thinking / cache) per chat, per day and per week
- Forwarding of agent slash commands (`/plan`, `/compact`, `/goal`, `/boost`, `/btw`)
- Voice messages, photos/screenshots and documents
- Push notifications in Telegram when a reply finishes in `tmux` (`src/bot/notify-hook.mjs` + `~/.gemini/config/hooks.json`)
- Interactive `tmux` launcher `scripts/ag`

## Link a repository to a project

To tell delegated agents which GitHub repository belongs to a project, add `.orbit-project.json` to the canonical project folder (`<PROJECTS_DIR>/<project>`, not a task worktree):

```json
{ "linkedRepo": "example-org/example-repo" }
```

Use a GitHub `owner/repo` identifier, not a URL, path, or credential. The bot reads this optional setting when preparing the delegated agent's prompt. It appends the configured repository and instructs the agent to make code changes on a separate task branch, using its assigned branch if one is already prepared. A missing or invalid config leaves the brief unchanged. This setting does not clone a repository, change a Git remote, provide access, create a worktree, or grant approval for operations such as push, merge, or deploy.

## Shared bot for a team (pilot)

[Isolation and Mini App](tenant-security.md) · [Client management and doctor](tenant-cli.md)

One bot and one Telegram token: each regular user gets a separate process under **their own unprivileged Linux UID**, with a private `HOME`, projects and history. The gateway is the only process that reads Telegram updates; the token is never passed to regular users. Only **private chats** work for them (`chat.id === Telegram user ID`). An optional **trusted administrator** can keep their previous root environment, sessions and group topics when moving from a personal bot (see below). A root administrator has access to all environments and to the token on disk; this is not end-to-end encryption.

**Network protection:** before starting workers, the gateway applies per-UID `nftables` rules (blocking loopback, private and link-local ranges, and the host's own addresses; the exception is DNS at `127.0.0.53:53`). If the rules cannot be installed, the gateway does not start. Root and `nft` are required. The rules persist after the gateway stops: this is deliberate fail-closed behavior, and the UID of a deleted user stays on the block list until an administrator cleans it up manually. This is **not** a full network sandbox: publicly reachable internal services, new host addresses, unix sockets and other networks must be checked separately. If a CLI uses a local proxy for authorization, the blocked localhost will require a different sign-in method. Check access under each UID before onboarding colleagues.

1. Place a clean copy of the repository in `/opt/orbit` (the directory and files are readable by regular Linux users; **do not copy your personal `.env`, `data/` or keys there**). Adjust the path in `deploy/orbit-gateway.service` if the location differs.
2. Create `/etc/agy-bot` with mode `0700` and the file `/etc/agy-bot/users.json` containing `[]` with mode `0600` (owned by root). Create `/etc/agy-bot/gateway.env` with `BOT_TOKEN`, `ORBIT_INVITER_ID` and, if needed, the checklist address (see the [example](../deploy/gateway.env.example)), with mode `0600`. Do not forward CLI keys in Telegram and do not add them to the gateway config.
3. First stop the personal instance that uses the same token; then install `deploy/orbit-gateway.service` as `/etc/systemd/system/orbit-gateway.service`, run `systemctl daemon-reload` and `systemctl enable --now orbit-gateway`. At this stage the gateway only answers `/id`, `/setup` and `/start` from clients that have not been added yet, and runs no tasks for anyone.
4. Invitations can be sent by the owner of the ID in `ORBIT_INVITER_ID` (without creating a root worker) or by a trusted root administrator. Each person gets their Telegram ID by sending `/id` to the bot in a private chat. The trusted administrator sends `/invite <Telegram-ID>` to the bot **in a private chat**: the gateway creates a separate Linux user with a private `HOME` and `HOME/projects`, applies network protection for that UID and grants access without a restart. Do not give these system users `sudo`, Docker access or access to other privileged services.
5. Install the CLI agents users may use (in the shared PATH, not only in the administrator's home folder) and the GitHub CLI `gh`. The invited person sends `/start` in a private chat, chooses a subscription and signs in to the CLI through the bot. For private repositories they open `/git`, enter a one-time code on the GitHub site and use their own GitHub account; no password or token is sent in Telegram. Start with 2-3 trusted colleagues and check access under each UID.

### Keep the administrator's current root session when migrating

This is an optional mode for an existing privileged account, not for clients. **Before starting the gateway**, prepare private (0700) system HOME for UID 0 and a `projects/` directory inside it. Create a private data directory (0700) and a settings file (0600) inside that HOME, or use the ones you already have. Add to `gateway.env`:

```text
ORBIT_ADMIN_ID=<administrator's personal Telegram ID>
ORBIT_ADMIN_DATA_DIR=<absolute path to the data directory>
ORBIT_ADMIN_ENV_FILE=<absolute path to the administrator's settings file>
```

For publishing, set `TELEGRAM_POST_CHANNEL` in `gateway.env` itself. Publishing is disabled by default.

In `users.json` add the entry `{ "telegramId": <the same ID>, "uid": 0, "gid": 0, "home": "<system HOME of UID 0>", "admin": true }`. This exception is available only for the ID in `ORBIT_ADMIN_ID`, and only for the root account with the system home directory of UID 0; the previous projects, `state.json`, history, CLI context and topics stay in place. Do not add colleagues this way: the root worker is a trusted administrator and is **not isolated** from their data. The gateway token and the old `.env` must stay inaccessible to regular UIDs. When switching over, do not run the old and new pollers at the same time.

The gateway keeps the Telegram offset in `/var/lib/agy-bot-gateway/offset.json` across restarts. This is not a transactional queue: if a crash happens in the middle of a run, a task may run twice or fail to finish. Do not entrust the pilot bot with irreversible operations without manual review.

Verification: the administrator checks `systemctl status orbit-gateway`, a colleague sends `/start` to the bot **in a private chat**, picks their project via `/projects` and tries a test task. Make sure they see only their own projects and history, and that another user cannot read their files. Do not give the agent access to corporate repositories until you have verified the environment permissions and CLI authorization for each person.

In shared mode, `tmux` notifications through `src/bot/notify-hook.mjs` are not connected yet: the hook is designed for a personal instance. The bot's interactive commands and its session history work inside each user's own account.

**Important:** the root gateway and the system administrator remain trusted. Isolation does not protect users from a malicious administrator or from a compromise of the gateway itself. Publishing the repository does not by itself enable this mode: installing it on a server is a separate action.

## Open model on Vast (trusted administrator only)

In a private chat or topic: `/vast coder 10`, `/vast eco 5` or `/vast max 20` (the number is the spending limit in USD; $10 if omitted). The bot rents a GPU in the background and sends a message to the same chat after the model has actually answered. After that, the current chat automatically selects the `vast` agent; subsequent messages run in the already selected project folder and its own session history. `/vast status` shows the state and spending, `/vast stop` ends the rental. Only one preset runs at a time for the whole bot. The chosen spending limit and the service cap of 3 hours apply.

Repositories are not listed in the Vast settings: the current `PROJECTS_DIR`, project and topic worktree are used. For new development, choose a shared directory or create a folder via "➕ Project", then ask the agent to clone the given Git repository or create a new one through the `gh` already configured on the server.

Server installation (by the administrator, after reviewing the code):

```bash
python3 -m venv /opt/orbit/.venv-vast
/opt/orbit/.venv-vast/bin/pip install -r /opt/orbit/src/vast/proxy/requirements.txt
install -m 600 deploy/vast.env.example /etc/agy-bot/vast.env
# Fill in VAST_API_KEY in /etc/agy-bot/vast.env without sending it to Telegram.
install -m 644 deploy/orbit-vast@.service /etc/systemd/system/orbit-vast@.service
systemctl daemon-reload
```

The service is not enabled at boot: the bot starts it only on command. `ExecStopPost` removes only the instance labeled `agy-vast-<preset>`; a local Workbench with other labels is not affected. When the gateway restarts, the wait for readiness is resumed from the saved state; the running model stays in a separate systemd service.

## Subscription limit

When a Claude session ends with "You've hit your 5-hour limit · resets 4:20pm (Europe/Berlin)" (or the weekly or Opus limit), the bot does not lose the work:

- the session stays at the head of its queue and is saved in `state.json` (`limitQueue`): session id, project, last task title, chat. Nothing else is stored, no prompt text;
- you get one message, edited as things change: "Claude limit until 16:20, N tasks on pause". Errors from workers are not forwarded to the orchestrator one by one. `/limit` shows the same and has "Continue now" and "Drop the queue";
- new Claude tasks that arrive during the limit wait in the same queue;
- worker results, timers and worker signals for the orchestrator go on at once at a free account with their own text; without a free account they wait like the rest. The reserve account is never taken for this;
- an operation you approved is not repeated, because part of it may already be done. You and the orchestrator get that reason. Calls and Siri answer with a short phrase. The CLI's own limit line is never shown;
- a session whose background commands (a render, a build) still run gets up to `LIMIT_BG_WAIT_MIN` minutes for them (default 30; the orchestrator at most 2). Commands that still use the CPU then (a render, long tests) go on up to `LIMIT_BG_MAX_MIN` minutes (default 240; not measured for sessions on another host). After that they are stopped, the chat says so and the continued session is told to check them. An approved operation is not stopped: you get a message with a Stop button;
- 90 seconds after the reset time the bot sends a one-turn Haiku probe. If the limit is still on, it retries after 2, 4, 8, 16 and then every 30 minutes;
- then it continues sessions in the same conversation, 5 at a time, 15 minutes between waves: the orchestrator first, then tasks you started yourself, then the rest. The continuation text asks the agent to run `git status`, commit locally and bring the task to a report; it does not push, merge or deploy;
- the CLI reports its usage windows (`rate_limit_event`: 5 hours and week, as shares of the limit). While the 5-hour window is above 90% full (or the week above 97%) a new wave is held back. Each account of the pool has windows of its own, so the reading is kept per account.

If the reset time cannot be read (no time zone in the text), the bot assumes 5 hours plus a margin and the probe corrects it. Variables: `LIMIT_AUTORESUME=0` (off), `LIMIT_WAVE_SIZE`, `LIMIT_WAVE_PAUSE_MIN`, `LIMIT_WAVE_MAX_UTIL`, `LIMIT_BG_WAIT_MIN`, `LIMIT_BG_MAX_MIN`. Other agents (Codex, Gemini) use the same queue and the reset time from their text, but have no probe: they resume on the clock. There is no switch to another agent.

### Which Claude account is spent first

With several `CLAUDE_SUBSCRIPTIONS` new sessions go to the least busy account. `CLAUDE_SUB_PRIORITY=second,default` spends them in order instead: a new session goes to the first account of the list that has not hit its limit, and to the next one only while the previous ones are exhausted; accounts not listed come last. The buttons under `/usage` do the same without a restart; the choice is saved in `state.json` and overrides the variable. Sessions that already run keep their account.

The orchestrator leader is the exception: when its account hits the limit and another one is free, it starts a new session on that account with the recent lines of the dialog. `🔑 Claude account` in the orchestrator menu moves it by hand. When every account is limited, its messages are queued until the reset. Chat titles, the channel assistant and the cloud contractor use the first free account of the same order.

`CLAUDE_SUB_DISABLED=second` takes an account out: new sessions never get it, also when every other account is exhausted (they wait for the reset), it has no button, and it is not asked for usage readings. The leader is never moved to it either, and chat titles, the channel assistant and the cloud contractor do not use it. Nothing runs on it any more: a session that started on it continues as a new session on another account with the recent lines of the dialog (the old session file stays; you get a short note, and later resumes of the old one lead to the new one), and work that was waiting for its reset is removed from the queue with a message. Restart needed.

`CLAUDE_SUB_RESERVE=second` keeps one account in reserve, for example a key that is not yours to spend freely. The key stays connected but is manual-only. The bot never picks it by itself: not for new sessions, not for the orchestrator leader, not for chat titles, the channel assistant or the cloud contractor, and not to continue waiting work. While the ordinary account is at its limit, a waiting task has the button `🚨 Urgent: run on the reserve` with what is left there (the last reading and its time). The button sends that one task to the reserve, in a new session with the recent lines of the dialog; whatever comes after it uses the ordinary accounts again. If the reserve hits its limit too, the task goes back to waiting. Restart needed.

The switch of new tasks (the `🔑 Claude account` menu, or asking the orchestrator in your own message) holds until you turn it off. While it is on, every new task of yours and of the orchestrator starts on the reserve, from its automatic turns too, and a session that sits on the reserve goes on there. Sessions of the ordinary account stay, work that already waited for a limit does not move, ticket triage never goes to the reserve, and the tasks a night shift takes from its list need the shift's own permission. While it is on, no task is started on an ordinary account that has `CLAUDE_SUB_FLOOR_PCT` percent (default 3, `0` turns it off) or less left of its 5-hour or weekly window: it waits for the reset, and the rest is left to the orchestrator. Runs already going are not stopped. When the reserve itself hits its limit, its sessions and new tasks wait for its reset (a run cut off there continues there), and you are told once with a button that moves them to the ordinary account until that reset. The switch of the orchestrator is separate and behaves as before.

The owner can also switch to it by hand, in the orchestrator menu under `🔑 Claude account`, where it is listed with what is left there. There are two separate switches: the orchestrator (only its dialog moves, in a new session with the recent lines, its automatic wake-ups included) and new tasks (new sessions the owner starts; waiting and existing sessions stay). While that switch is on, a session it sent to the reserve stays there for whatever its own task brings next: agent messages, timers, replies. Switching back releases them; work that waited for a limit is never moved to the reserve. The choice holds until the owner returns to the ordinary account; no restart or settings change is needed. It is shown in the menu and in `/usage`. When the ordinary account is free again after being busy, the bot says so once and switches nothing. The orchestrator itself can switch only when the owner asks for it in that very message, never from a wake-up, a worker report or a delegated task.

For a night shift the owner can open the reserve until a given time (`/orchestrator shift both 10:00`, [Night shift](orbit-autonomy.md#night-shift-work-all-night)). It applies to tasks of the shift only and ends by itself.

### Usage accounting and forecast

Every Claude run appends one line to `<data>/usage/ledger.jsonl` (kept 45 days, mode 600): input, output, cache-read and cache-write tokens and the cost per model family, effort, project, session, task id, task type (from the title, or else the text of the task, by simple rules; neither is stored), time, and the 5-hour / weekly window readings the CLI reported. The limit probe is recorded as well (type `probe`).

- **Whose percentages.** The percentages and reset times are Claude's own figures, never computed from tokens. `/usage` shows every account of `CLAUDE_SUBSCRIPTIONS` separately with the time of its reading. Two sources: the windows each run reports (`rate_limit_event`), and, for an account with an interactive login (`claude /login`, `.credentials.json` with the `user:profile` scope), the endpoint behind `/usage` of Claude Code, asked when `/usage` or `/limit` is opened or the orchestrator line is built, at most every 3 minutes. Tokens from `claude setup-token` do not have that scope: such an account is as fresh as its last run; for live figures log it in to its own `CLAUDE_SUB_<ID>_CONFIG_DIR`. If the `~/.claude` login is not what the runs use, its reading counts only for the account with the same weekly reset. When a reading is over an hour old or its window has ended, `/usage` shows "≈X% (estimate from tokens)": the last reading plus the spend since against the calibrated capacity; the queue and the planner ignore it.
- **Codex and Antigravity.** Their runs are written to the same file with the model id, tokens, effort and duration, without a price. A Codex line has `cx`: the used share of the week before and after the run and the reset time. The figure comes from the Codex CLI (`codex app-server`, about a second, no tokens); if it does not answer, from the last file in `~/.codex/sessions`, and only if that reading is at most five minutes away from the run. The CLI must be signed in to the same account the proxy uses. When Codex runs overlap, the growth is marked `shared` and is never assigned to one of them; the split by tokens (uncached input 1, output 5, cached input 0.1) is an estimate and is called rough. Antigravity quota comes from `agy usage --json` (no model is run): the weekly and 5-hour window of each model group, kept as the spent share and the reset time (empty when the CLI gives none). It is written into the line of each `agy` run (`ag`: before and after) and once an hour (lines of kind `limits`). `/usage`, the weekly summary and the orchestrator's line show the latest reading without waiting for the CLI; a missing, signed-out or silent CLI, or another format, reads "no data".
- **Outcome of a task.** Lines of kind `outcome` hold ids and one word: `accepted`, `rework` (the result had to be redone) or `discarded`. The owner's decisions on backlog results are read from the backlog rows themselves (`outcomes[]`, `src/orchestra/outcome.mjs`) and come first; the journal lines hold the rest: a cancelled or returned item and the mark of the orchestrator (`orchestra_usage`, op `mark`, a session id). A stopped task whose session never ran again counts as discarded. Everything else is unknown.
- **Weekly summary.** `/usage week`, or `orchestra_usage` op `week`: twelve lines at most.
- **Session totals.** A resumed session reports the cost and tokens of the whole session; the file keeps them as reported and every reader counts the difference to the previous line of that session. A fork starts from the total of its parent and is compared with the parent.
- **Changed limits.** Promotions (2x) are already inside the percentages. The capacity is counted only from the data after the last known change; add your own moments (a new plan) with `LIMIT_CHANGES=2027-02-01T10:00Z,...`.
- **Capacity.** For each window the readings are cut into segments in which utilization grew by at least 2%; the spend of the same time (runs share their cost over their duration) is regressed on it with non-negative least squares. Cache tokens are weighted by the fit (the price ratios are only the prior), a constant draw from outside the bot is a separate term, and the interval comes from a seeded bootstrap. Capacity is shown in API-equivalent dollars with a rough token count at the recent mix. Fewer than 8 segments, fewer than 3 windows seen, little coverage or a wide interval mark it as a draft; a family with too little data of its own uses the pooled value (`*`). Other clients on the same account lower the estimate.
- **Profiles.** A task is every run with the same task id (resumes after a limit or a restart, helpers inside the run) plus the tasks the orchestrator delegated from it. Median and p80 per type (bug, feature, audit, research, infra, test, docs, other), per type and model, per model, and overall; fewer than 3 tasks is no profile.
- **Forecast and planner.** `fits` when the p80 of the task is within what is left before the ceiling (90% for 5 hours, 97% for the week), `tight` when only the median is, otherwise `does not fit`. The wave planner runs tasks in priority order against the remainder, offers Sonnet (Haiku for docs, tests and small tasks) when the heavier model does not fit, and otherwise defers to the reset (+90 s); a deferral over a day is flagged. With no profile or capacity the forecast is `unknown` and never blocks.
- **Where it shows.** `/usage` (windows, capacity, 24 h and week tops by project and task, pace to the reset, heavy tasks that still fit; `/usage chat` is the old token view), one line in the orchestrator context, and a `usage` field in every `delegate` result.
- **Variables.** `USAGE_PLAN=advise` (default) only reports; `enforce` postpones background delegations that do not fit: the task (project, agent, text, delivery route) is stored in the bot state and a timer `usage-wake:<id>` is added to the orchestrator scheduler (visible in `/orchestrator timers`, cancelling it cancels the task) for the window reset + 90 s. At the wake-up the forecast is repeated and the due tasks start in waves of `LIMIT_WAVE_SIZE` with `LIMIT_WAVE_PAUSE_MIN` between waves, after the limit queue has brought back its paused sessions; what still does not fit gets a new timer. The delegate result is `{deferred, id, wakeAt, suggest?}`. A task the owner started himself, or one with an approval, is never postponed; `off` hides the forecast. `USAGE_LEDGER=0` stops writing.

## Telegram Mini App

Set `TMA_URL` (public HTTPS, reverse-proxied to `127.0.0.1:${TMA_PORT:-8787}`) in `.env` and restart the bot.
The bot sets the chat menu button and adds "✨ Open app" to `/menu`.
The app (`src/miniapp/web/`, no build step) shows the current chat, lets you send messages, stop a run, switch
chats/projects/agents, and renders markdown and code blocks. API access is owner-only (Telegram `initData` HMAC).
Replies are still mirrored to the Telegram chat.

Orbit pins the orchestrator above project sessions. The orbit icon in a project returns to it without
starting the microphone. The theme button overrides the Telegram palette (dark outside Telegram).
Message replay synthesizes the displayed text, not the original microphone recording. The voice and
speed come from call settings. Fish Audio sends cleaned text off-device; choose Dmitri or Irina for
local Piper (`RTC_PYTHON`, `RTC_ESPEAK`, `RTC_PIPER_DIR`). Replay does not silently change providers.
The authenticated replay route takes at most 1,200 characters per segment, up to 24 requests/minute
per bot, with two simultaneous syntheses and a five-minute, 16 MiB in-memory audio cache.

For the browser smoke test, set `TMA_TEST_PLAYWRIGHT` to the Playwright module path and supply the
three local Piper variables above. `node --test test/orbit.test.mjs` uses signed test data and a
simulated Telegram host. Set `ORBIT_PREVIEW_DIR` to an existing directory to save the screenshots.

## Agent bridge (MCP server `orbit`)

`scripts/agent-bridge.mjs` gives agents the ORBIT tools (`orchestra_*`, `ask_agent`, `send_files`, `generate_image`,
`youtube_*`, `watch_deployment`). Claude Code sessions started by the bot get it automatically under the MCP name
`orbit`, so the tools appear as `mcp__orbit__orchestra_send` and so on (the name was `agy-bot` before;
`ORBIT_MCP_NAME=agy-bot` restores it temporarily if your hooks or permissions match on the old prefix).
To give the same tools to agents started outside the bot, register it once under the same name:

```bash
claude mcp add -s user orbit -- node /path/to/orbit/scripts/agent-bridge.mjs
codex mcp add orbit -- node /path/to/orbit/scripts/agent-bridge.mjs
gemini mcp add -s user orbit node /path/to/orbit/scripts/agent-bridge.mjs
```

Use one name per host. A second registration of the same bridge under another name (for example an older
`agy-bot` or a custom one) gives the model two identical tool sets; the Vast agent switches such copies off.

## Worktrees

Branch workspaces created by the bot live in `~/.local/share/orbit/worktrees/<project>/` (override with
`ORBIT_WORKTREES_DIR`, legacy `AGY_WORKTREES_DIR`, in the service environment), not in `PROJECTS_DIR`. An install that already
has `~/.local/share/agy/worktrees` keeps using it until it is migrated (`docs/rebrand-plan.md`). Topic branches are
named `orbit/topic-<id>`; older `agy/topic-<id>` branches are still recognized. Linked worktrees and `*-archive-*` folders inside `PROJECTS_DIR`
are hidden from the project and session lists.

**Dependencies.** When a task starts in a new worktree, `node_modules` is hard-linked from the main copy if the lock file is
the same and the main copy is really installed from it (npm and pnpm state files are compared). Tool caches (`node_modules/.vite` and
other dot folders) are not taken. It is not a symlink on purpose: `npm ci` in a symlinked `node_modules` empties the main copy, and
workspace links would lead to the main copy's sources. Otherwise nothing is installed; the agent is told the install command that
uses the package manager's shared cache. For a worktree made by hand: `node scripts/worktree-deps.mjs <folder>`.

**Codex.** A new Codex task always gets its own worktree and branch, also in a chat where the main folder is selected: its sandbox
(`workspace-write`) is the working folder, and git's folder stays read-only in it. So the bot makes the commit, outside the sandbox:
`{"action":"commit","message":"...","files":["src/a.mjs"]}` on stdin of `node scripts/orchestra-call.mjs`. The agent is told the command in every turn.
- The folder and the branch are fixed when the task starts; the request carries a message and up to 1000 files, nothing else. Deleted files are listed too.
- Refused: the shared project folder, another copy, the main branch, a path outside the copy or through a symbolic link, git's own files, a nested
  repository, ignored files, files under a git filter (LFS, git-crypt), files over 95 MB, and anything that looks like a secret.
- No hook, filter, signing program or owner config runs, and nothing is fetched or pushed. A project's own `pre-commit` and `commit-msg` checks are
  therefore skipped; the answer names them (`hooksNotRun`), and the agent should run the same checks itself.
- The command needs the bot's socket: `CODEX_EXTRA_ARGS=-c 'sandbox_workspace_write.network_access=true'`. Without network access in the sandbox Codex asks its reviewer for every call.
  With it the sandbox does not stop `git push` by itself: pushes are governed by the approval rules, not by this command.
- Codex sessions that began in the shared folder stay there; they are told not to edit it.

**Sparse checkout.** A project with heavy folders in git can leave them out of new worktrees: put
`{"worktree": {"sparseExclude": ["assets", "public/models"]}}` into `.orbit-project.json` in its main folder (plain paths, no
patterns). The main copy keeps every file. Agents are told what is missing and how to get it
(`git sparse-checkout add '/<path>/'`). Exclude only what ordinary tasks can do without: a build or test that reads it fails.

**Scratch.** Every worktree gets a git-ignored `tmp/` (`.orbit-tmp/` when the project tracks its own `tmp/`). Agents are told to put
builds, profiles and other bulky output there; it is deleted with the worktree. One task may keep 2 GB in it
(`ORBIT_TASK_SCRATCH_GB`, 0 = no limit): a running Claude session over the budget is told to delete raw frames and old builds, and
again at twice the size. For other agents the excess is only logged.

**Removal.** A worktree that no chat has selected is removed 15 min after its session ends (`ORBIT_WORKTREE_GRACE_MIN`) when nothing
in it is unsaved; the branch stays. If the session continues later (also in a reopened or old topic), the worktree is put back at the same path first, so the dialog is kept. Other idle
managed worktrees are removed after 6 h, and one selected by a chat when its branch is merged into `origin`'s default branch and it has
been idle for 24 h. Never removed: uncommitted or untracked files, an unfinished merge or rebase, commits outside any branch, a folder
some process works in or holds a file open in. A result waiting for review does not hold its folder: the review reads the branch.
Ignored files that may be data (a test database, `.env`, logs) do not keep a copy when they are small (up to 64 MB): they are packed
into `<worktrees>/.released/`, compared with the originals, and unpacked when the folder comes back; larger ones stay where they are. The folder is mode 0700 and its files 0600 (the bot's user
only). An archive is deleted after 30 days (`ORBIT_ARCHIVE_KEEP_DAYS`): the folder then still comes back, without those files. Regenerable output (`node_modules`, `tmp`,
`dist`, `build`, caches) and ignored files identical to the main copy do not count. To declare another ignored folder of a project
disposable: `git config --add orbit.scratch <folder>/` in the project. Worktrees kept for any of these reasons and untouched for 24 h
(`ORBIT_WORKTREE_REPORT_HOURS`) are listed to the owner in one message, each at most once a week.

**Disk guard.** Below `ORBIT_DISK_MIN_FREE_GB` (default 10 GB, or a tenth of a smaller disk; 0 = off) no worktree is created. Finished
worktrees are collected at once, a delegated task waits in the queue and says why, backlog items stay in the backlog, and agents'
own `git worktree add` is refused.

**Room for heavy tasks.** A heavy task starts on this server only with 30 GB free (15 % of a smaller disk,
`ORBIT_DISK_HEAVY_MIN_FREE_GB`); below that it waits in its place and says why, or goes to another host.

**Low space.** Below 40 GB (the two minimums together, `ORBIT_DISK_RELIEF_GB`) Orbit also releases clean copies of tasks that only wait
(for a limit or in a queue; the folder is put back before they start), then removes build output and `tmp` entries older than 6 h from
copies where nothing runs. Uncommitted work and running tasks are never touched.

**Regular cleanup.** `ORBIT_DISK_CLEAN` is `list` by default: the log says what would go. `on` cleans, `off` does neither.
- *Copies that stay* (uncommitted code, large ignored data) lose what can be made again once the task is over: `tmp`, `dist`, caches,
  `node_modules` (linked again when the session continues). A copy selected in a chat is tidied after 6 h without work. Everything git sees stays, so do ignored data, `.env`, scripts and notes
  up to 256 KB in `tmp`, and any folder with a `.git` inside.
- *`/tmp`*, once a day: entries untouched for 3 days that no process or container uses and that are provably ours. The proof is a
  session journal that names the entry and ran when it was made, or a name made by `mkdtemp` with a prefix found in the code of your projects.
  Entries without proof stay, and so does code outside any git repository: it may be the only copy.
- *Session journals* of Claude Code silent for 3 days are packed into `~/.claude/journal-archive`, checked, and unpacked by the bot right before
  the session continues. They are deleted 90 days after the session fell silent (`ORBIT_JOURNAL_KEEP_DAYS`, 0 = never). For a terminal: `node scripts/disk-clean.mjs --restore <session id>`, then `claude --resume`.

`node scripts/disk-clean.mjs [copies] [tmp] [journals]` prints the lists with sizes and changes nothing. What the cleanup took away is listed by
name in `disk-removed.jsonl` in the data folder. A copy that has to stay as it is for a while:
`git worktree lock --reason "orbit-hold-until=2026-12-31T00:00:00+03:00 why" <folder>`.

**Full disk.** The owner is told when the disk is 80 % full (`ORBIT_DISK_TARGET_PERCENT`, 0 = off) and again at every further 5 %.

**Disk history.** Once an hour free space and the size of working copies by project, docker, containerd, projects and `/tmp` are
recorded in `disk-history.jsonl` in the data folder (30 days). `/status` shows the growth over a day and a week with the main culprit,
and the owner gets one warning when at the current pace the room ends within 24 h. `ORBIT_DISK_WATCH=0` turns it off.

In the Mini App, tap the branch chip in the chat header to switch or create a branch.

### Keeping agents from littering worktrees

- Claude-based agents get a system-prompt rule (other agents get it on the first prompt of a new chat), the native
  `EnterWorktree` tool is disabled, and a `PreToolUse` hook (`scripts/worktree-guard.mjs`) rejects `git worktree add`
  outside `ORBIT_WORKTREES_DIR` (exported to agents).
- As a safety net the janitor also removes worktrees agents made on their own (e.g. `PROJECTS_DIR/<name>-x`,
  `.claude/worktrees`) when they are clean, every commit is already on a remote, no process runs inside them and they
  have been idle for 48 h. This last step is off unless `ORBIT_FOREIGN_WORKTREE_SWEEP=1` is set.
