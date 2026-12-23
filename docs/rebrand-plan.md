# Rebrand plan: agy-bot → ORBIT

Everything a person or an agent sees is called ORBIT. "agy" and "Antigravity" remain only for the Antigravity
provider (its CLI is `agy`, agent id `agy`, `AGY_BIN`, `AGY_EXTRA_ARGS`, `~/.gemini/antigravity-cli`).

Names live in one place: `src/brand.mjs`.

## Done in code (backward compatible)

| Was | Now | Compatibility |
|---|---|---|
| MCP server `agy-bot` (`mcp__agy-bot__orchestra_*`) for bot-launched Claude/Vast sessions | `orbit` (`mcp__orbit__orchestra_*`) | `ORBIT_MCP_NAME=agy-bot` restores the old name; a host config entry still named `agy-bot` is treated as a duplicate copy and switched off for Vast |
| Bridge `serverInfo.name` `coding-agent-bridge` | `orbit` | none needed |
| Toolkit MCP `agy-toolkit`, `agy-browser`, `agy-telegram` (`agy-telegram-userbot`) | `orbit-toolkit`, `orbit-browser`, `orbit-telegram` (`orbit-telegram-userbot`) | browser guard accepts both `mcp__orbit-browser__` and `mcp__agy-browser__` |
| Vast prompt tool names `mcp__agy-*__…` | `mcp__orbit…__…`, bridge part follows `ORBIT_MCP_NAME` | none needed |
| Topic branches `agy/topic-<hex>` | `orbit/topic-<hex>` | `agy/topic-*` still recognized by the janitor, the Mini App branch list and the status card |
| Worktree root `~/.local/share/agy/worktrees` | `~/.local/share/orbit/worktrees` | a host that already has `agy/worktrees` (and no `orbit/worktrees`) keeps using it; `AGY_WORKTREES_DIR` still works |
| Operator settings `AGY_<NAME>` | `ORBIT_<NAME>` (documented name) | `ORBIT_` wins and is moved to `AGY_` at startup, so env filters keyed on `AGY_*` keep working; old `AGY_` names keep working |
| Setup wizard writes `AGY_FOREIGN_WORKTREE_SWEEP=0` | `ORBIT_FOREIGN_WORKTREE_SWEEP=0` | old `.env` files keep working |
| `safe-restart.sh` reads `AGY_GATEWAY_UNIT` | `ORBIT_GATEWAY_UNIT`, then `AGY_GATEWAY_UNIT` | |
| Vast unit `orbit-vast@` hardcoded (a host with only `agy-vast@` could not start Vast) | auto: `orbit-vast@` if installed, else `agy-vast@`; `ORBIT_VAST_UNIT` overrides | |
| Temp dirs `agy-youtube-*` | `orbit-youtube-*` | stale `agy-youtube-*` dirs are still swept |

Operator settings covered by the alias: `WORKTREES_DIR`, `FOREIGN_WORKTREE_SWEEP`, `SYNC_EXCLUDE`, `SYNC_INCLUDE`,
`PURGE_TOPIC_THREADS`, `DRAIN_TIMEOUT_MS`, `WARM_VOICE`, `SETUP_URL`, `SETUP_DOMAIN`, `SETUP_PORT`, `INVITER_ID`,
`USERS_FILE`, `GATEWAY_OFFSET_FILE`, `GATEWAY_UNIT`, `ADMIN_ID`, `ADMIN_DATA_DIR`, `ADMIN_ENV_FILE`, `CODEX_BRIDGE_ENABLED`.
The ORBIT_ value is read by the bot, the gateway and `provision-user`; the hosted runner sets its own values.

Internal plumbing variables stay `AGY_*` for now (`AGY_WORKER_MODE`, `AGY_ADMIN_MODE`, `AGY_BOT_DATA_DIR`,
`AGY_FILE_SOCKET`, `AGY_FILE_TOKEN`, `AGY_TASK_ID`, `AGY_CLOUD_CONTRACT`, `AGY_AGENT_BRIDGE_DEPTH`, `AGY_BOT_SILENT`,
test hooks). They are set by ORBIT itself, never by people, and several security filters match them by prefix
(agent env scrub, contractor env, runner, `jail.mjs`). Renaming them needs a coordinated change of every filter in one
commit, with tests that a renamed secret never reaches an agent. Agents can still see `AGY_TASK_ID`/`AGY_FILE_*` in their
environment; that is the only visible remainder.

## Not changed yet (needs a planned migration)

Each step is independent. Run one at a time, check, then go on. Steps 1-3 restart the bot, so the last command of
each step is the restart, and the checks happen afterwards.

### 1. Host MCP registrations (`legacy-bridge` → `orbit`), low risk

`legacy-bridge` is not a separate server: it is the same ORBIT bridge (`<checkout>/scripts/agent-bridge.mjs`, where `<checkout>` is the `agy-bot` folder in `PROJECTS_DIR`)
registered by hand in this host's user configs (`~/.claude.json` → `mcpServers.legacy-bridge`,
`~/.codex/config.toml` → `[mcp_servers.legacy-bridge]`). Bot-launched Claude sessions therefore see the tools twice
(`mcp__agy-bot__*`, now `mcp__orbit__*`, plus `mcp__legacy-bridge__*`); Codex sessions see them only as `legacy-bridge`.
The name has nothing to do with the Example Platform platform tools (`other-platform` is a different server).

1. `claude mcp remove -s user legacy-bridge && claude mcp add -s user orbit -- node <checkout>/scripts/agent-bridge.mjs`
2. In `~/.codex/config.toml` rename the section `[mcp_servers.legacy-bridge]` to `[mcp_servers.orbit]`.
3. Check: a new Claude session lists only `mcp__orbit__*`; a new Codex session lists `orbit` tools.

Risk: sessions that are running keep the old names until their next start; nothing in code, hooks or permissions on
this host matches `legacy-bridge` or `mcp__agy-bot__` (checked). Rollback: rename back.

### 2. systemd units (`agy-gateway.service`, `agy-bot.service`, `agy-vast@.service`), medium risk

The host runs `agy-gateway.service` (drop-in `10-restart-recovery.conf`, working dir `/opt/agy-bot-unified`) and has
`agy-vast@.service`; `agy-bot.service` is masked. The repo ships `orbit-gateway.service` and `orbit-vast@.service`.

1. Copy the current unit and drop-ins to `orbit-gateway.service` / `orbit-gateway.service.d/` with the same
   `WorkingDirectory`, `ExecStart` and `EnvironmentFile`; copy `agy-vast@.service` to `orbit-vast@.service`.
2. `systemctl daemon-reload`; `systemctl disable agy-gateway.service`; `systemctl enable orbit-gateway.service`.
3. Set `ORBIT_GATEWAY_UNIT=orbit-gateway.service` where `safe-restart.sh` is used (or rely on the default).
4. Last command: `systemctl stop agy-gateway.service && systemctl start orbit-gateway.service` (this ends the agent session).
5. Afterwards: `/status`, a test message, a Vast start/stop (`orbit-vast@` is now picked automatically), then remove
   the old unit files.

Risk: a wrong drop-in loses restart recovery; two gateways polling one bot token at once (old not stopped) produce
409 conflicts. `watch_deployment` targets and any scripts naming `agy-gateway.service` must be updated.
`agy-android-adb-tunnel.service` belongs to the Example Platform emulator setup, not to ORBIT; only its description says AGY.

### 3. Data and config paths, high risk

| Path | Used by | Migration |
|---|---|---|
| `/etc/agy-bot/{gateway,hosted,vast}.env`, `users.json` | units, `provision-user`, `vast-keys` (`VAST_ENV_FILE`) | move to `/etc/orbit/`, point `EnvironmentFile`, `ORBIT_USERS_FILE`, `VAST_ENV_FILE` there; keep a symlink for one release |
| `/var/lib/agy-bot-gateway/offset.json` (`StateDirectory=agy-bot-gateway`) | gateway | set `ORBIT_GATEWAY_OFFSET_FILE` to the new path after copying the file, otherwise old updates are replayed |
| `/run/agy-bot-vast-budget.env`, `/var/lib/agy-vast-%i`, label `agy-vast` | Vast unit, `vast-session` | change together with step 2 for Vast; the label must match running instances or `ExecStopPost` will not destroy them |
| `~/.local/share/agy-bot` (worker data: `state.json`, memory, credentials, tmp) | every client home, runner, `worker-recovery` | needs code that reads the new path with fallback to the old one and moves the folder while the worker is stopped; client homes are owned by clients, so the move must run as that user |
| `~/.local/share/agy/worktrees` | open topic worktrees | `git worktree move` each one while no agent runs in it, then remove the old folder (new code switches automatically once `orbit/worktrees` exists, so do it all at once) |
| `~/.local/share/agy/{toolkit,tg-venv}`, `~/.config/agy-toolkit` (Telegram session, accounts) | toolkit, userbot | move with a fallback in `toolkit/config.mjs`, `channel/userbot.mjs`, `tg_core.py`; the encrypted session must not be lost |

### 4. Repository and checkout name, high risk

The `agy-bot` checkout in `PROJECTS_DIR` is also an ORBIT project itself: its folder name is the project key, so the Telegram topic,
saved sessions, approvals and workspace bindings (`state.workspaceDirs["<chat>:agy-bot"]`) are keyed on it, and host MCP
configs and hooks point at `<checkout>/scripts/...`.

1. Rename the GitHub repository (GitHub redirects the old URL); update `origin` in every checkout.
2. Rename the folder only together with a state migration that rewrites the project key in `state.json` and
   renames the forum topic, otherwise the bot creates a new topic and loses the old sessions.
3. Update host MCP configs (step 1), hooks in `~/.claude/settings.json`, systemd `WorkingDirectory`, `/opt/agy-bot*`
   deploy copies.

Risk: the bot loses track of its own project, sessions and approvals; agents in other projects lose the bridge until
their configs point at the new path. Do it last, in a quiet window, with a state backup.

## Transition: keep the old MCP name for now

While this host's hooks, permission rules and agent prompts still match `mcp__agy-bot__*`, deploy with the old bridge name:

1. Add `ORBIT_MCP_NAME=agy-bot` to the environment of **both** the gateway and the worker (the env file of each service unit,
   for example `/etc/agy-bot/gateway.env` for the gateway and the worker's own settings file). The name is read when the bot
   builds the bridge entry for a Claude/Vast session, so it must be set before the restart, not after.
2. Restart the gateway and the worker. New sessions then list `mcp__agy-bot__orchestra_*`; sessions started earlier keep the
   name they were launched with until they are restarted.
3. Check one new session: the tool list shows `mcp__agy-bot__*` only (no `mcp__orbit__*`).
4. When every hook, permission rule and prompt matches `mcp__orbit__*` (grep `~/.claude/settings.json`, project settings and
   the host MCP config), remove `ORBIT_MCP_NAME`, restart both services, and check that a new session lists `mcp__orbit__*`.

The setting does not rename anything else: toolkit servers stay `orbit-*` and the browser guard accepts both prefixes.
