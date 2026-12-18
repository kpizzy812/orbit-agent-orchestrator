# Vast toolkit

Ready-made tools for the `vast` agent (open models through vastproxy and vLLM). They are connected automatically
through `--mcp-config` (see `src/toolkit/config.mjs`); set `VAST_TOOLKIT=0` to turn everything off.
No npm dependencies. Secrets only via env or an encrypted file outside the repository; configs hold `${VAR}` references.

## What is included

| Server | Tools | Needs |
|---|---|---|
| `agy-toolkit` (always) | `web_search`, `web_fetch` (markdown, paged), `workspace_save/read/list` | `curl`; a search backend (below) |
| `agy-browser` (optional) | Playwright MCP: navigate, click, type, screenshot, page text | `BROWSER_MCP_URL` |
| `agy-telegram` (optional) | `tg_dialogs`, `tg_read`, `tg_search`, `tg_stats`, `tg_export_csv` (+ `tg_send`, `tg_join` only with `TG_ALLOW_WRITE=1`) | Telethon session |

## Search

Provider order: `BRAVE_API_KEY` → `TAVILY_API_KEY` → self-hosted SearXNG (`SEARXNG_URL`, default `http://127.0.0.1:8888`).
Force one with `TOOLKIT_SEARCH_PROVIDER=brave|tavily|searxng`.
SearXNG: `export SEARXNG_SECRET=$(openssl rand -hex 32); docker compose -f deploy/searxng/docker-compose.yml up -d`.

## Browser (never on the Example Platform master)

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

## Isolation of the Vast agent

Three layers (all on by default for `vast`; `VAST_JAIL=0` turns off the mount sandbox only):

1. **Environment**: `vastAgentEnv` drops everything that looks like a secret (`*TOKEN*`, `*SECRET*`, `*KEY*`, `*PASSWORD*`, `*HASH*`, cloud/SSH
   variables, bot and Vast/HF keys). Only the toolkit allow-list stays (search keys, `TOOLKIT_*`, proxy routing).
2. **PreToolUse hook** `scripts/vast-jail.mjs` (policy in `src/toolkit/jail.mjs`, fails closed): paths must lie in the project/worktree folder,
   its main repository's `.git`, the task folder, `/tmp` or read-only system dirs. Secret names (`.env*` except `*.example`, keys, `credentials*`,
   `.ssh`, `.aws`, …), `/opt`, `/proc`, `~/.config`, `~/.claude`, the bot's `data` are refused everywhere, even inside the project.
   Symlinks are resolved. `env`/`printenv`, `$HOME`-style paths, `eval`/`| sh`/`base64 -d` are refused. It is a guard rail: a shell can still build
   a path the checker does not see — which is why layer 3 exists.
3. **Mount sandbox** `scripts/vast-sandbox.sh` (unshare + setpriv, needs root): the agent process and everything it starts see empty tmpfs instead of
   `/opt`, `~/.ssh`, `~/.aws`, `~/.config`, the projects folder, the worktrees folder (only the current worktree and its repository's `.git` are
   put back), the bot's data/`.env`, and secret-named files inside the project (`.env` → empty). `CAP_SYS_ADMIN` is dropped, so `umount` fails.
   Not hidden: other system paths, the network, `~/.claude` session files (only `.credentials.json` is masked).

Private projects: `sealedDirs` now also lists `<worktrees>/<project>` (before, a worktree of a sealed project was not guarded).
Still open: the `private-guard` hook and the jail exist only for Claude-framework agents; Codex, Gemini and agy have no equivalent
hook; the `ask_agent`/`send_files` bridge accepts paths under the projects folder only and does not know about worktrees.

## Vast agent and the orchestrator bridge

In code, `vast` runs without the `agy-bot` bridge (`usesClaudeBridge = usesClaudeFramework && agent.id !== 'vast'`): `orchestra_*`, `generate_image`,
`send_files` are NOT available to it; the prompt falls back to the `scripts/orchestra-call.mjs` CLI. `generate_image` additionally needs Codex.
