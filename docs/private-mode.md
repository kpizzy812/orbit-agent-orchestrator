# Private contour

Private projects are worked on only by an open model on a GPU you rent on Vast.ai. Cloud agents (Claude, Codex, Gemini, Antigravity) do not get them unless you explicitly allow it. Everything is controlled from `/private` (administrator only).

## What the owner sees

- `/private` shows the state of Vast (off / starting / ready, spend, minutes until auto-stop), the orchestrator mode and the private projects, with buttons.
- A private project is marked 🔒 in `/projects`, in the main menu, in the Mini App project list and in session lists. In the Mini App "New chat" sheet, each project has a lock switch.
- Writing in a private project with a cloud agent selected switches the chat to Vast. If Vast is off you get a plain message ("Vast is off ... nothing was run") with start buttons, never a silent fallback to the cloud.
- "☁️ Allow cloud for <project>" is the explicit soft override. Revoke it with the same button.
- "🔒 Private orchestrator (Vast)" runs the orchestrator of this chat on Vast. It may call other private agents. It may call cloud agents only after you press "Let it call cloud agents", and never into a sealed project. With that switch on, Vast can also hire a cloud agent as a contractor that works outside the project and sends back a patch (see Cloud contractor below).

## Backend choice

The `vast` agent already existed: Claude Code CLI pointed at a local gateway (`src/vast/proxy`) that rents the GPU and talks to vLLM. It already provides the full tool loop (read/edit files, bash in the project worktree), sessions, streaming and the orchestrator hooks, and with its environment (no Anthropic credentials, telemetry off) nothing leaves for Anthropic. It was kept as the private backend instead of adding a second harness:

| Option | Verdict |
| --- | --- |
| Existing `vast` agent (Claude Code CLI + local gateway) | Chosen: integrated, tested, no new dependency. The client binary is closed source, but it only talks to `127.0.0.1`. |
| opencode | Open source and supports any OpenAI-compatible `baseURL`, but needs a new output parser, session handling and install step; not worth duplicating. Possible later via `ORBIT_PRIVATE_AGENTS` + `agents.custom.json`. |
| aider | Edit-format driven, no real tool/bash loop. Rejected. |
| OpenHands | Docker sandbox, heavy. Rejected. |
| Own thin loop | Most code to maintain for the least capability. Rejected. |

Any additional local-model agent can be declared private with `ORBIT_PRIVATE_AGENTS=id1,id2`.

## Server variables

In `/etc/agy-bot/vast.env` (override path with `VAST_ENV_FILE`; read by the `orbit-vast@.service` gateway; never exposed to agents or chat):

- `VAST_API_KEY` (required) - Vast.ai key.
- `BUDGET_USD` - spend cap per launch (the bot also passes the limit from `/vast coder 10`).
- `HF_TOKEN` - optional, to download weights.

In the bot `.env`:

- `VAST_IDLE_MINUTES` - stop the GPU after this many idle minutes (default 30, `0` = off).
- `VAST_ENDPOINT` - address of the local gateway, loopback only (default `http://127.0.0.1:4000`; must match `PROXY_PORT`).
- `VAST_ENV_FILE` - optional override for the Vast credentials file (default `/etc/agy-bot/vast.env`).
- `ORBIT_PRIVATE_AGENTS` - optional extra agent ids treated as private.

The bot removes every `VAST_*`, `HF_TOKEN` and `HUGGING_FACE*` variable from the environment of all agent processes.

## Managing Vast and Hugging Face keys

From `/settings` (or Menu → **Settings → Vast & Hugging Face keys**), the trusted administrator in a **private chat** with the bot can view boolean configuration status (never values, prefixes or lengths) and set, update or remove `VAST_API_KEY` and `HF_TOKEN`:

- **Secure Mini App form (recommended when `TMA_URL` is configured):** opens `/keys.html` over HTTPS authenticated with Telegram Mini App `initData` (`GET`/`POST /api/private/keys`). Password-masked inputs are cleared immediately after submission and on page hide; the secret never enters Telegram chat, Bot API message updates or chat queues.
- **One-time chat input:** arms a single-use 2-minute window scoped strictly to the owner's private chat (`/cancel` or the Cancel button aborts). Incoming private messages are intercepted before logs, batches, commands, history, queues and agents, and immediately auto-deleted (`deleteMessage`) even on validation error, storage error, timeout or restart. If deletion fails, the bot warns the owner and does not save.
- **Timeout and restart leak guard:** state metadata only (`key`, `status`, timestamps — never any secret) is flushed synchronously to `state.json`. If the input window expires or the bot restarts while armed, input fails closed into a 10-minute quarantine that deletes and blocks the next private message from reaching agents until the owner taps **Resume normal chat**, sends `/cancel`, or starts a fresh entry.
- **Protected storage:** written atomically (`0600`, symlink-checked) to `VAST_ENV_FILE` (`/etc/agy-bot/vast.env`), preserving comments and other variables such as `BUDGET_USD`. Changes take effect on the next Vast start.

## Model and GPU

Existing presets: `coder` (default; a coding model, one 80 GB card), `eco` (27B in FP8 on a single 80 GB+ card, about $1.3-1.6/h) and `max` (180B MoE on 2x140 GB, about $8/h). Start with `coder`/`eco`. Presets, models and disk sizes live in `src/vast/proxy/vastproxy.py`. The first start downloads weights (up to 40-60 minutes); after an idle stop or `/vast stop` the instance is destroyed, so the next start pays that wait again.

## Isolation

Sealed means: private and no cloud grant.

- Every agent start passes `privacy.check` (`runTaskBody`), so chat, Mini App, orchestrator, timers and restored jobs cannot start a cloud agent in a sealed project. The orchestrator `dispatch` repeats the check.
- A cloud orchestrator does not see sealed projects or their sessions, cannot delegate or send to them, and a sealed project's worker cannot notify it; its results are not queued as events or returned to it.
- Memory: a private orchestrator uses its own memory scope (`@orchestrator:private`); recalled memory of a sealed project is never given to a cloud agent; private runs never write global memory. Events produced in private mode are dropped when the orchestrator returns to the cloud.
- Auto-titles (a cloud model) skip private conversations. Voice (cloud STT/TTS, voice brain, Siri) is refused for private runs and while the orchestrator is private.
- Cloud Claude-framework agents get a PreToolUse guard (`scripts/private-guard.mjs`) and the `ask_agent`/image bridge refuses sealed folders. The guard also recognises names with spaces or quotes, symlinks into a sealed folder and recursive searches started above one. The folder list is mirrored to `data/private-dirs.json`. Other cloud agents receive a prompt note only.
- Public export: `scripts/privacy-lint.mjs` and `scripts/export-public.mjs` read the private project names from the bot state (`ORBIT_STATE_FILE`, default `data/state.json`) and fail on any distributable line that names one. `data/` is never exported.
- A damaged `privacy` field in `state.json` stops the bot instead of unsealing projects.

## Cloud contractor (`cloud_contract`)

A private agent (Vast, as a worker in a private project or as the private orchestrator) can hire a cloud agent to write code and get the result back inside the contour. The bridge tool is `cloud_contract(agent, task, files?, snippets?, model?)`; it is offered only to private agents.

How it works:

1. Vast writes the brief itself (`task`) and chooses what to send: `files` (files or folders inside its own working folder, up to the whole project) and `snippets` (inline text with a relative file name).
2. The bot checks the call: the caller must be a private agent, and the owner's **"Let it call cloud agents"** switch (`privacy.cloudWorkers()`) must be on; otherwise the call is refused with a plain message and nothing is created.
3. The chosen files are copied into a one-off folder under the system temp directory (never under `PROJECTS_DIR`, so never inside a sealed project; the bot refuses a temp root that is). The cloud agent starts there with no project history, no memory, no orchestrator tools and no route back to the bot.
4. The cloud agent edits files in that folder and writes a short report. The bot diffs the folder against what was sent and returns the report plus a `git apply` patch to Vast, then deletes the folder (on success, failure and timeout).
5. Vast applies and verifies the patch in the private project itself. The cloud never writes to the project.

Rules and limits:

- Whatever the caller names goes to the cloud: files, whole folders (`files: ["."]` is a copy of the whole project) and inline snippets. There is no size limit and no per-file accounting; the owner accepts that. Inside folders the copy skips `.git`, `node_modules`, symlinks and secret-looking files (`.env`, keys, credentials); such a file named directly is refused. Paths must be inside the caller's working folder.
- Each call leaves one line in the bot log ("Vast called <agent> as a cloud contractor") and one JSON line (time, caller, agent, status; no content) in `data/cloud-contracts.jsonl`.
- At most two contracts run at once; a contract is stopped after `CLOUD_CONTRACT_TIMEOUT_MS` (default 10 minutes, at most 30). The task text is capped at 100,000 characters (command-line limit).
- Agents: `claude`, `gemini`, `agy`, `codex`. Codex never runs on an Astra model (it burns the usage limit): the model is always passed explicitly. If Vast names a model with `astra` in it, the call is refused with a clear error; if it names none, the bot uses `CLOUD_CONTRACT_CODEX_MODEL`, else the first non-Astra model from the Codex model list, else it refuses and asks for a model.
- Claude runs without Bash, web tools, sub-agents or MCP, with `--no-session-persistence`, and every file tool passes `scripts/contract-guard.mjs`, which allows only the contractor folder. The other agents run in the folder with their edit-only modes; they have no path hook.
- The contractor process environment drops the bot route (`AGY_FILE_*`), Vast and Hugging Face variables, `BOT_TOKEN` and `OWNER_ID`.

The same switch covers the other bridge tools that send text to a cloud model (`ask_agent`, `generate_image`, `youtube_analyze`): a private agent's bridge asks the bot before each call and refuses while the switch is off or the bot does not answer.

Settings (bot `.env`): `CLOUD_CONTRACT_TIMEOUT_MS`, `CLOUD_CONTRACT_CODEX_MODEL` (optional default Codex model, never an Astra one).

Honest limits: this is a routing policy, not an OS sandbox: Gemini, Antigravity and Codex are confined to the folder only by their working directory and modes.

## Limits (be aware)

- This is routing and context policy, not an OS sandbox. Agents run as the same user: a cloud agent started in the shared `General` folder could still read a sealed folder with a command the guard cannot parse, and non-Claude cloud agents have no hook. Keep sensitive work out of `General`.
- Telegram itself carries your messages and the replies. Private mode keeps them away from cloud agents, not from Telegram.
- Granting cloud access also lets cloud agents resume that project's earlier sessions.
- Existing history of a project you flag stays on disk; cloud sessions made earlier are simply blocked.
- The name-based export check is heuristic (names under 3 characters are ignored).
- Chat-based key input briefly transits Telegram's servers (and in gateway mode, Node IPC plus the inbound `textLength` metadata log in `gateway.mjs`) before `deleteMessage` executes, and may appear in device notifications or client cache. Use the HTTPS Mini App form (`TMA_URL`) or edit `/etc/agy-bot/vast.env` directly over SSH to keep secrets out of Telegram completely.
- `deleteMessage` depends on Telegram Bot API availability; if deletion fails, the message remains in chat until deleted manually (the bot warns and refuses to save).
- The post-expiry / post-restart leak guard lasts 10 minutes (or one caught message); messages sent after that quarantine window revert to normal chat routing.
- Writing `/etc/agy-bot/vast.env` requires filesystem write access for the bot process; non-root setups need an explicit `VAST_ENV_FILE` or matching permissions. Updating keys does not restart an active GPU instance and syntax validation does not make a live Vast.ai / Hugging Face API call.

## Tests

`test/private-*.test.mjs` (policy, cloud contractor, orchestrator routing and isolation, UI, idle stop, guard, lint, bot-level refusal, protected key storage and one-time secret input), plus the export test in `test/export-public.test.mjs`.
