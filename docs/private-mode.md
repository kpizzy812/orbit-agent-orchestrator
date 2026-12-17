# Private contour

Private projects are worked on only by an open model on a GPU you rent on Vast.ai. Cloud agents (Claude, Codex, Gemini, Antigravity) do not get them unless you explicitly allow it. Everything is controlled from `/private` (administrator only).

## What the owner sees

- `/private` shows the state of Vast (off / starting / ready, spend, minutes until auto-stop), the orchestrator mode and the private projects, with buttons.
- A private project is marked 🔒 in `/projects`, in the main menu, in the Mini App project list and in session lists. In the Mini App "New chat" sheet, each project has a lock switch.
- Writing in a private project with a cloud agent selected switches the chat to Vast. If Vast is off you get a plain message ("Vast is off ... nothing was run") with start buttons, never a silent fallback to the cloud.
- "☁️ Allow cloud for <project>" is the explicit soft override. Revoke it with the same button.
- "🔒 Private orchestrator (Vast)" runs the orchestrator of this chat on Vast. It may call other private agents. It may call cloud agents only after you press "Let it call cloud agents", and never into a sealed project.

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

In `/etc/agy-bot/vast.env` (read only by the `orbit-vast@.service` gateway; never by the bot, an agent or the chat):

- `VAST_API_KEY` (required) - Vast.ai key.
- `BUDGET_USD` - spend cap per launch (the bot also passes the limit from `/vast coder 10`).
- `HF_TOKEN` - optional, to download weights.

In the bot `.env`:

- `VAST_IDLE_MINUTES` - stop the GPU after this many idle minutes (default 30, `0` = off).
- `VAST_ENDPOINT` - address of the local gateway, loopback only (default `http://127.0.0.1:4000`; must match `PROXY_PORT`).
- `ORBIT_PRIVATE_AGENTS` - optional extra agent ids treated as private.

The bot removes every `VAST_*` and `HF_TOKEN` variable from the environment of all agent processes.

## Model and GPU

Existing presets: `coder` (default; a coding model, one 80 GB card), `eco` (27B in FP8 on a single 80 GB+ card, about $1.3-1.6/h) and `max` (180B MoE on 2x140 GB, about $8/h). Start with `coder`/`eco`. Presets, models and disk sizes live in `src/vast/proxy/vastproxy.py`. The first start downloads weights (up to 40-60 minutes); after an idle stop or `/vast stop` the instance is destroyed, so the next start pays that wait again.

## Isolation

Sealed means: private and no cloud grant.

- Every agent start passes `privacy.check` (`runTaskBody`), so chat, Mini App, orchestrator, timers and restored jobs cannot start a cloud agent in a sealed project. The orchestrator `dispatch` repeats the check.
- A cloud orchestrator does not see sealed projects or their sessions, cannot delegate or send to them, and a sealed project's worker cannot notify it; its results are not queued as events or returned to it.
- Memory: a private orchestrator uses its own memory scope (`@orchestrator:private`); recalled memory of a sealed project is never given to a cloud agent; private runs never write global memory. Events produced in private mode are dropped when the orchestrator returns to the cloud.
- Auto-titles (a cloud model) skip private conversations. Voice (cloud STT/TTS, voice brain, Siri) is refused for private runs and while the orchestrator is private.
- Cloud Claude-framework agents get a PreToolUse guard (`scripts/private-guard.mjs`) and the `ask_agent`/image bridge refuses sealed folders. The folder list is mirrored to `data/private-dirs.json`. Other cloud agents receive a prompt note only.
- Public export: `scripts/privacy-lint.mjs` and `scripts/export-public.mjs` read the private project names from the bot state (`ORBIT_STATE_FILE`, default `data/state.json`) and fail on any distributable line that names one. `data/` is never exported.
- A damaged `privacy` field in `state.json` stops the bot instead of unsealing projects.

## Limits (be aware)

- This is routing and context policy, not an OS sandbox. Agents run as the same user: a cloud agent started in the shared `General` folder could still read a sealed folder with a command the guard cannot parse, and non-Claude cloud agents have no hook. Keep sensitive work out of `General`.
- Telegram itself carries your messages and the replies. Private mode keeps them away from cloud agents, not from Telegram.
- Granting cloud access also lets cloud agents resume that project's earlier sessions.
- Existing history of a project you flag stays on disk; cloud sessions made earlier are simply blocked.
- The name-based export check is heuristic (names under 3 characters are ignored).

## Tests

`test/private-*.test.mjs` (policy, orchestrator routing and isolation, UI, idle stop, guard, lint, bot-level refusal), plus the export test in `test/export-public.test.mjs`.
