# Vast toolkit

Ready-made tools for the `vast` agent (open models through vastproxy and vLLM). They are connected automatically
through `--mcp-config` (see `src/toolkit/config.mjs`); set `VAST_TOOLKIT=0` to turn everything off.
No npm dependencies. Secrets only via env or an encrypted file outside the repository; configs hold `${VAR}` references.

## What is included

| Server | Tools | Needs |
|---|---|---|
| `orbit-toolkit` (always) | `web_search`, `web_fetch` (markdown, paged), `task_file_save/read/list` | `curl`; a search backend (below) |
| `orbit-browser` (optional) | Playwright MCP: navigate, click, type, screenshot, page text | `BROWSER_MCP_URL` |
| `orbit-telegram` (optional) | `tg_dialogs`, `tg_read`, `tg_search`, `tg_stats`, `tg_export_csv` (+ `tg_send`, `tg_join` only with `TG_ALLOW_WRITE=1`) | Telethon session |

## Search

Provider order: `BRAVE_API_KEY` → `TAVILY_API_KEY` → self-hosted SearXNG (`SEARXNG_URL`, default `http://127.0.0.1:8888`).
Force one with `TOOLKIT_SEARCH_PROVIDER=brave|tavily|searxng`.
SearXNG: `export SEARXNG_SECRET=$(openssl rand -hex 32); docker compose -f deploy/searxng/docker-compose.yml up -d`.

## Browser (never on the main host)

Chromium runs on the Vast instance. Set `BROWSER_MCP=1` for vastproxy: it adds port 8001 to the instance, `serve.sh` installs
Node, Playwright MCP and Chromium (best effort, logs in `/var/log/playwright-mcp.log`) and starts a TLS + bearer front on 8001.
vastproxy forwards `http://127.0.0.1:4000/browser/...` to it with its verified certificate, so in the bot `.env` set
`BROWSER_MCP_URL=http://127.0.0.1:4000/browser/mcp` (no token needed locally).
Install takes a few minutes after the instance starts; the first call may return 404 until it is up.
**Status: the serve.sh/vastproxy browser path is written but NOT tested on a real instance.**
Alternative: a separate host with `npx @playwright/mcp --headless --port 8931 --host 0.0.0.0` behind TLS/auth; set
`BROWSER_MCP_URL` and `BROWSER_MCP_TOKEN` (sent as a bearer header).

## Proxy

One setting shared by web_search/web_fetch and the Telegram userbot: `TOOLKIT_PROXIES`
(comma/newline list) and/or `TOOLKIT_PROXY_FILE` (one URL per line, `#` comments). Schemes: http, https, socks4, socks5.
Round-robin rotation; a failing proxy is skipped for 2 minutes and the request is retried on the next one. Credentials in URLs are
masked in errors and passed to curl through stdin, not argv. Playwright on Vast has its own egress: set `--proxy-server`
in `serve.sh` if you need a proxy there.

## Telegram userbot (read-only, several accounts)

Accounts are not the owner's main one and run on a separate VM. Setup on that VM:

1. Per account: `api_id` / `api_hash` from my.telegram.org (the account's own phone) and its own proxy.
2. `pip install -r src/toolkit/userbot/requirements.txt`
3. Accounts file outside the repo, mode 0600 (`TG_ACCOUNTS_FILE`, e.g. `~/.config/agy-toolkit/accounts.json`):
   `{"accounts":[{"name":"a1","api_id":123,"api_hash_env":"TG_HASH_A1","proxy":"socks5://user:pass@host:1080"}, ...]}`
   (`api_hash` may be inline instead of `api_hash_env`; `session_file` is optional, default `~/.config/agy-toolkit/tg-<name>.session.enc`).
4. `python3 src/toolkit/userbot/tg_login.py --gen-key` → keep as `TG_SESSION_KEY` in the secret store/env. Then per account:
   `TG_SESSION_KEY=… TG_ACCOUNTS_FILE=… python3 src/toolkit/userbot/tg_login.py --account a1` (phone, code, 2FA in the terminal;
   the login goes through that account's proxy). Sessions are Fernet-encrypted, mode 0600.
   A single account without a file still works via `TG_API_ID`/`TG_API_HASH` (+ shared `TOOLKIT_PROXIES`).

**QR login (owner's own account).** `set -a; . ~/.config/agy-toolkit/tg.env; set +a; python3 src/toolkit/userbot/tg_login_qr.py --qr-dir DIR`
writes `DIR/qr.png` (refreshed every ~30 s) and `DIR/status`; scan in Telegram → Settings → Devices. Login and every later
connection use the same Android fingerprint (`tg_core.DEVICE_PROFILE`) and the pinned proxy. If a cloud password (2FA) is set, status becomes
`PASSWORD`: write it to `DIR/2fa` (one-shot, deleted after reading) - never into chat.

**Accounts and proxies.** Every account has its own pinned proxy and its own rate limiter. An account without a proxy is refused
(no silent direct connection; `TG_REQUIRE_PROXY=0` relaxes this). Tools take an optional `account`; otherwise the account is chosen per
task (stable hash of `AGY_TASK_ID`/cwd, so tasks spread across accounts). On FloodWait the account is cooled down for the
requested time and the request moves to the next healthy account (`TG_ROTATE=0` to disable). `tg_accounts` shows cooldowns.
Rotation only helps for chats every account can read; others return a normal error.

**Remote host.** Run on the userbot VM: `TG_MCP_TOKEN=<32+ chars> TG_MCP_HOST=0.0.0.0 TG_MCP_CERT=… TG_MCP_KEY=… python3 src/toolkit/userbot/tg_mcp.py --http`
(port `TG_MCP_PORT`, default 8765; endpoint `/mcp`). Non-loopback without TLS is refused (`TG_MCP_INSECURE=1` only if TLS is
terminated in front). Bearer token is compared in constant time; no access log. On the bot side set `TG_MCP_URL=https://<vm>:8765/mcp`
and `TG_MCP_TOKEN`; then no Telegram secrets live on the bot host or on Vast. Restrict the port to the bot's IP in the firewall.
CSV exports are written on the VM (task folder there), not on the bot host.

Safety: no sending or joining unless `TG_ALLOW_WRITE=1` (set on the VM). Limits per account: `TG_MIN_INTERVAL` (1.5 s),
`TG_MAX_PER_MIN` (20), `TG_MAX_MESSAGES` (200 per read), `TG_MAX_STATS_MESSAGES` (2000). FloodWait is never slept through.
CSV cells starting with `= + - @` are neutralised.

## Reliability for open models

Arguments are coerced (`"5"` → 5, `"true"` → true, clamped to min/max); unknown or missing arguments return a message listing
the allowed names. Every result is capped (`TOOLKIT_MAX_TOOL_CHARS`, 12000); pages are `TOOLKIT_PAGE_CHARS` (6000) with an explicit
"call again with page=N / offset=N" hint.

## Vast system prompt and guards

`src/vast/vast-prompt.mjs` is appended to Claude Code's system prompt for every Vast run (`role: leader` for the orchestrator, `worker` otherwise):
code is written by a contractor via `cloud_contract` (Vast writes the brief, applies the patch with `git apply`, runs the tests), browser repeat rules and
a 10-call budget, and short examples of correct calls. In code:

- `scripts/vast-browser-guard.mjs` (PreToolUse hook on `mcp__orbit-browser__*`, added by the Vast agent itself, so bot and harness are identical) refuses
  navigating to the URL you are already on and repeating a full `browser_snapshot` with nothing changed in between, and caps browser calls
  (`VAST_BROWSER_MAX_CALLS`, default 30 per 10 minutes). The refusal text tells the model to answer from what it has.
- Validation errors of the bridge and toolkit tools coerce harmless slips (`"2"` → 2, a single path → list) and end with `Correct call: tool {...}` built from the schema.
- Name collisions: toolkit file tools are `task_file_save/read/list` (were `workspace_*`); Claude's own `WebFetch` is off for Vast (use `web_fetch`);
  another copy of the bridge in the host's user config (for example `legacy-bridge` or the old `agy-bot`) is switched off, `orbit` stays.

### Live comparison (same 8 scenarios, harness `scripts/vast-live-harness.mjs`, host MCP servers connected)

| | coder (80B FP8, 1×RTX PRO 6000, $1.26/h) | max (180B MoE FP8, 2×H200 NVL, $7.54/h, effort medium) |
|---|---|---|
| Argument errors | 0 | 1 (fixed itself from the hint) |
| Browser calls on the example.com task | 2 (was 49 before the guard) | 2 |
| Used cloud_contract, tests green | yes | yes |
| Scenarios passed | 8/8 | 8/8 |
| Start to ready (weights + vLLM) | 8.2 min | 11.8 min |
| Scenarios | 133 s | 229 s |
| Spend by the gateway meter | $0.22 | $1.93 |

## Workspace, budget, timeout

Each task folder: `$TOOLKIT_WORKDIR/<task>` (default `~/.local/share/agy/toolkit/tasks/<AGY_TASK_ID or hash of cwd>`), mode 0700, no path escapes.
Budget per task: `TOOLKIT_MAX_CALLS` (300), `TOOLKIT_MAX_BYTES` (200 MB), `TOOLKIT_TASK_TIMEOUT_MIN` (120). When exhausted tools answer
"stop and report". The GPU spend limit stays with vastproxy (`BUDGET_USD`).

## What the owner must provide

- Search: a Brave or Tavily key, or run SearXNG (needs docker and `SEARXNG_SECRET`).
- Telegram: a VM, per account api_id/api_hash + phone login + a dedicated proxy, `TG_SESSION_KEY`, `TG_MCP_TOKEN`, a TLS cert for the VM, Telethon installed.
- Browser: `BROWSER_MCP=1` for vastproxy and a first real-instance check.
- Proxies (optional): list or file.

## Tests

`node --test test/toolkit.test.mjs` and `python3 -I test/test_toolkit_userbot.py` (mocks; no network, no Telethon needed).

## Vast as the orchestrator leader (from the code; live run still pending)

- Same rights as the Claude orchestrator: no jail, no env scrub; the `orbit` MCP bridge (`orchestra_*`, `ask_agent`, `generate_image`,
  `send_files`, `youtube_*`, `watch_deployment`) is now given to `vast` too (`VAST_BRIDGE=0` restores the old CLI-only `orchestra-call.mjs` mode).
  `generate_image` and `youtube_analyze` still need Codex logged in (`codexEnabled`); `ask_agent` works for agy/claude/codex.
- `vast` is a *private* agent (`PRIVATE_AGENT_IDS`), so a vast leader is a "private orchestrator": `privacy.checkDispatch` refuses
  delegate/send to cloud agents (claude, codex, agy) until `/private → "Let it call cloud agents"` (`state.privacy.cloudWorkers`) is on.
  With the switch on, delegation to cloud agents works; the project itself must not be sealed for a cloud worker (`privacy.check`).
  Also: voice is off in private orchestrator mode, and the leader keeps its own memory scope.
- Timer wake-ups run a new task on the leader agent; that task is skipped with a notice if the Vast session is not `ready`
  (instance stopped by `VAST_IDLE_MINUTES`, or never started). Keep the instance warm (`KEEP_WARM=1`, `VAST_IDLE_MINUTES=0`) for long pipelines.

## Optional isolation (OFF by default)

`VAST_JAIL=1` in the bot `.env` turns on, for the `vast` agent only:

- An environment scrub of secret-looking variables and a PreToolUse hook (`scripts/vast-jail.mjs`, policy in `src/toolkit/jail.mjs`). A hook that cannot start blocks the call.
- A file system view of its own (`scripts/vast-sandbox.sh`, needs root, `unshare`, `setpriv`, `pivot_root`). Everything not listed here is hidden or read-only: the
  system is read-only; `/root`, `/home`, `/opt`, `/srv`, other projects, the bot's data and `.env`, `/run` with its service sockets and the disks in `/dev` are not there; the home folder is empty
  except for the agent's own Claude settings and sessions, kept in `<bot data>/vast-jail`. Writable: the project folder, the toolkit folder and its own `/tmp`. The process
  has no right to mount, load modules or trace others and cannot gain any.
- `.git/config`, hooks and worktree links of the project are read-only for the agent. The bot's own git calls ignore commands planted in a repository's config (`src/agents/safe-git.mjs`), so Git LFS and
  other filters do not run in them.
- `VAST_JAIL_ALLOW=/a:/b` adds folders, `VAST_JAIL_DENY=/c` hides more.

Default: none of it, vast has the orchestrator's rights. Not covered: the network (the agent can reach services on localhost), processor and memory use, and what you do with the result. Files the
agent wrote in the project (scripts, `.claude/settings.json`, git attributes) are untrusted: review the diff before running them or opening the folder with an agent that is not in the sandbox.

Also fixed regardless: `sealedDirs` covers `<worktrees>/<project>` for private projects.
