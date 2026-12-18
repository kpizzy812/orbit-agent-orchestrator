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

## Telegram userbot (read-only)

1. Get `api_id` / `api_hash` at my.telegram.org (owner account).
2. `pip install -r src/toolkit/userbot/requirements.txt`
3. `python3 src/toolkit/userbot/tg_login.py --gen-key` → put the key into env as `TG_SESSION_KEY`.
4. `TG_API_ID=… TG_API_HASH=… TG_SESSION_KEY=… python3 src/toolkit/userbot/tg_login.py` (phone, code, 2FA in the terminal).
   The session is stored Fernet-encrypted, mode 0600, at `~/.config/agy-toolkit/tg.session.enc` (`TG_SESSION_FILE`).
5. Put `TG_API_ID`, `TG_API_HASH`, `TG_SESSION_KEY` in the bot env. The server appears only when the session file exists.

Safety: no sending or joining unless `TG_ALLOW_WRITE=1`. Limits: `TG_MIN_INTERVAL` (1.5 s between calls), `TG_MAX_PER_MIN` (20),
`TG_MAX_MESSAGES` (200 per read), `TG_MAX_STATS_MESSAGES` (2000 per stats/export). FloodWait is never slept through: the
account cools down and the agent gets the wait time. CSV cells starting with `= + - @` are neutralised. CSV goes to the task folder.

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
- Telegram: api_id/api_hash, a one-time interactive login, `TG_SESSION_KEY` stored in the secret store, Telethon installed.
- Browser: `BROWSER_MCP=1` for vastproxy and a first real-instance check.
- Proxies (optional): list or file.

## Tests

`node --test test/toolkit.test.mjs` and `python3 -I test/test_toolkit_userbot.py` (mocks; no network, no Telethon needed).
