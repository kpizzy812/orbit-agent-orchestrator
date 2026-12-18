#!/usr/bin/env python3
"""Telegram analytics MCP server (Telethon). Read-only unless TG_ALLOW_WRITE=1. JSON-RPC over stdio."""
import asyncio
import json
import os
import sys
from datetime import datetime, timedelta, timezone

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import tg_core  # noqa: E402

READ_CAP = int(os.environ.get("TG_MAX_MESSAGES", "200"))        # per read/search call
STATS_CAP = int(os.environ.get("TG_MAX_STATS_MESSAGES", "2000"))  # per stats/export call
MAX_OUT = 12000
ALLOW_WRITE = os.environ.get("TG_ALLOW_WRITE") == "1"
limiter = tg_core.RateLimiter(float(os.environ.get("TG_MIN_INTERVAL", "1.5")), int(os.environ.get("TG_MAX_PER_MIN", "20")))
_client = None


def S(desc, **kw):
    return {"type": "string", "description": desc, **kw}


def I(desc, **kw):
    return {"type": "integer", "description": desc, **kw}


CHAT = S("Chat: @username, t.me link, numeric id, or exact title")
TOOLS = [
    ("tg_dialogs", "List the account's chats/channels (id, title, unread). Read-only.", {"limit": I("max 100, default 30")}, []),
    ("tg_read", "Read recent messages of a chat/channel (newest first), up to 200. Use offset_id from the previous page's last id to continue.",
     {"chat": CHAT, "limit": I("default 30"), "offset_id": I("read messages older than this id")}, ["chat"]),
    ("tg_search", "Search messages by text in one chat (or all chats if chat is omitted).",
     {"query": S("text"), "chat": CHAT, "limit": I("default 30")}, ["query"]),
    ("tg_stats", "Stats for the last N days of a channel: posts, views, reactions by emoji, best posting hours/weekdays, top posts.",
     {"chat": CHAT, "days": I("default 30"), "max_messages": I("scan cap, default 1000")}, ["chat"]),
    ("tg_export_csv", "Export the last N days of a chat to a CSV file in the task folder (id,date,views,forwards,reactions,text).",
     {"chat": CHAT, "days": I("default 30"), "path": S("relative file name, default <chat>.csv"), "max_messages": I("default 2000")}, ["chat"]),
]
if ALLOW_WRITE:
    TOOLS += [
        ("tg_send", "WRITE: send a message. Enabled only by TG_ALLOW_WRITE=1.", {"chat": CHAT, "text": S("message text")}, ["chat", "text"]),
        ("tg_join", "WRITE: join a public channel/chat. Enabled only by TG_ALLOW_WRITE=1.", {"chat": CHAT}, ["chat"]),
    ]


async def client():
    global _client
    if _client is None:
        from telethon import TelegramClient
        from telethon.sessions import StringSession
        path = os.environ.get("TG_SESSION_FILE", tg_core.DEFAULT_SESSION)
        if not os.environ.get("TG_SESSION_KEY") or not os.path.exists(path):
            raise RuntimeError("Telegram session is not set up: owner must run tg_login.py (see docs/vast-toolkit.md).")
        c = TelegramClient(StringSession(tg_core.load_session(path, os.environ["TG_SESSION_KEY"])),
                           int(os.environ["TG_API_ID"]), os.environ["TG_API_HASH"], proxy=tg_core.pick_proxy(),
                           flood_sleep_threshold=0)  # never sleep silently inside Telethon: surface FloodWait
        await c.connect()
        if not await c.is_user_authorized():
            raise RuntimeError("Telegram session expired: re-run tg_login.py.")
        _client = c
    return _client


async def call(coro_factory):
    """Every Telegram API round trip goes through here: rate limit + FloodWait handling."""
    from telethon.errors import FloodWaitError
    limiter.acquire()  # blocking sleep is fine: this server handles one request at a time
    try:
        return await coro_factory()
    except FloodWaitError as e:
        limiter.flood_wait(e.seconds)
        raise RuntimeError(f"Telegram FloodWait {e.seconds}s. Stop requests; try later.")


async def collect(chat, limit, days=None, search=None, offset_id=0):
    c = await client()
    since = datetime.now(timezone.utc) - timedelta(days=days) if days else None
    out = []
    # iter_messages fetches in batches of 100; each batch is one API call, so pace by batch.
    async for m in c.iter_messages(chat if chat else None, limit=limit, search=search, offset_id=offset_id, wait_time=float(os.environ.get("TG_MIN_INTERVAL", "1.5"))):
        if since and m.date < since:
            break
        out.append(m)
    return out


async def run_tool(name, a):
    cap = lambda v, d, m: max(1, min(int(v or d), m))  # noqa: E731
    c = await client()
    if name == "tg_dialogs":
        ds = await call(lambda: c.get_dialogs(limit=cap(a.get("limit"), 30, 100)))
        return "\n".join(f"{d.id}\t{d.name}\tunread={d.unread_count}" for d in ds)
    chat = a.get("chat")
    if name == "tg_read":
        ms = await call(lambda: collect(chat, cap(a.get("limit"), 30, READ_CAP), offset_id=int(a.get("offset_id") or 0)))
        rows = [tg_core.short(tg_core.row(m)) for m in ms]
        more = f"\n[older: call tg_read again with offset_id={ms[-1].id}]" if len(ms) == cap(a.get("limit"), 30, READ_CAP) else ""
        return "\n".join(rows) + more if rows else "No messages."
    if name == "tg_search":
        ms = await call(lambda: collect(chat, cap(a.get("limit"), 30, READ_CAP), search=a["query"]))
        return "\n".join(tg_core.short(tg_core.row(m)) for m in ms) or "Nothing found."
    if name == "tg_stats":
        ms = await call(lambda: collect(chat, cap(a.get("max_messages"), 1000, STATS_CAP), days=int(a.get("days") or 30)))
        return json.dumps(tg_core.stats(ms), ensure_ascii=False, indent=1)
    if name == "tg_export_csv":
        ms = await call(lambda: collect(chat, cap(a.get("max_messages"), 2000, STATS_CAP), days=int(a.get("days") or 30)))
        base = tg_core.task_dir()
        os.makedirs(base, exist_ok=True)
        rel = a.get("path") or (str(chat).strip("@/").replace("/", "_")[:60] + ".csv")
        dest = os.path.realpath(os.path.join(base, rel))
        if not dest.startswith(os.path.realpath(base) + os.sep):
            raise RuntimeError("Path escapes the task folder.")
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        with open(dest, "w", encoding="utf-8", newline="") as f:
            f.write(tg_core.to_csv(ms))
        return f"Exported {len(ms)} messages to {dest}"
    if ALLOW_WRITE and name == "tg_send":
        m = await call(lambda: c.send_message(chat, a["text"]))
        return f"Sent message #{m.id}"
    if ALLOW_WRITE and name == "tg_join":
        from telethon.tl.functions.channels import JoinChannelRequest
        await call(lambda: c(JoinChannelRequest(chat)))
        return "Joined."
    raise RuntimeError(f"Unknown tool: {name}")


def reply(i, **kw):
    sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": i, **kw}) + "\n")
    sys.stdout.flush()


async def handle(m):
    i, method = m.get("id"), m.get("method")
    if i is None:
        return
    if method == "initialize":
        return reply(i, result={"protocolVersion": (m.get("params") or {}).get("protocolVersion", "2024-11-05"),
                                "capabilities": {"tools": {"listChanged": False}}, "serverInfo": {"name": "agy-telegram-userbot", "version": "1.0.0"}})
    if method == "ping":
        return reply(i, result={})
    if method == "tools/list":
        return reply(i, result={"tools": [{"name": n, "description": d, "inputSchema": {"type": "object", "properties": p, "required": r, "additionalProperties": False}} for n, d, p, r in TOOLS]})
    if method == "tools/call":
        p = m.get("params") or {}
        try:
            if p.get("name") not in {t[0] for t in TOOLS}:
                raise RuntimeError(f"Unknown tool: {p.get('name')}")
            text = await run_tool(p["name"], p.get("arguments") or {})
            if len(text) > MAX_OUT:
                text = text[:MAX_OUT] + f"\n…[truncated {len(text) - MAX_OUT} chars; narrow the request or use tg_export_csv]"
            return reply(i, result={"content": [{"type": "text", "text": text}], "isError": False})
        except Exception as e:  # noqa: BLE001  (message only: never echo env/secrets)
            return reply(i, result={"content": [{"type": "text", "text": f"Error: {e}"}], "isError": True})
    reply(i, error={"code": -32601, "message": "Method not found."})


async def main():
    loop = asyncio.get_running_loop()
    while True:
        line = await loop.run_in_executor(None, sys.stdin.readline)
        if not line:
            break
        try:
            await handle(json.loads(line))
        except json.JSONDecodeError:
            pass


if __name__ == "__main__":
    asyncio.run(main())
