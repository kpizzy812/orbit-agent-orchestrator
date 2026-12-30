#!/usr/bin/env python3
"""Telegram analytics MCP server (Telethon). Read-only unless TG_ALLOW_WRITE=1.

Transports: stdio (default) or `--http` (token-protected, for running on a separate host).
Several accounts: see tg_core.load_accounts. Each account has its own pinned proxy, its own rate limiter,
and is rotated out for the FloodWait duration.
"""
import asyncio
import hmac
import json
import os
import ssl
import sys
import threading
from datetime import datetime, timedelta, timezone

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import tg_core  # noqa: E402

READ_CAP = int(os.environ.get("TG_MAX_MESSAGES", "200"))        # per read/search call
STATS_CAP = int(os.environ.get("TG_MAX_STATS_MESSAGES", "2000"))  # per stats/export call
MAX_OUT = 12000
MAX_BODY = 72 << 20  # up to 50 MiB of inline media plus the base64 and RPC envelope
CLIENT_TIMEOUT = 60  # seconds a silent HTTP client may hold its thread
ALLOW_WRITE = os.environ.get("TG_ALLOW_WRITE") == "1"
PUBLISH_ALLOW = tg_core.publish_allow()   # channels the account may post to (TG_PUBLISH_CHATS); independent of TG_ALLOW_WRITE
JSON_TOOLS = {"tg_folders", "tg_feed", "tg_publish", "tg_photo", "tg_post", "tg_media"}  # machine-readable replies: never truncated (they cap themselves)
_pool = None
_clients: dict = {}


class Flood(RuntimeError):
    def __init__(self, seconds):
        super().__init__(f"Telegram FloodWait {seconds}s")
        self.seconds = seconds


def pool():
    global _pool
    if _pool is None:
        accounts = tg_core.load_accounts()
        if not accounts:
            raise RuntimeError("No Telegram account configured (TG_ACCOUNTS_FILE or TG_API_ID/TG_API_HASH). See docs/vast-toolkit.md.")
        interval, per_min = float(os.environ.get("TG_MIN_INTERVAL", "1.5")), int(os.environ.get("TG_MAX_PER_MIN", "20"))
        _pool = tg_core.AccountPool(accounts, lambda: tg_core.RateLimiter(interval, per_min), rotate=os.environ.get("TG_ROTATE", "1") != "0")
    return _pool


def S(desc, **kw):
    return {"type": "string", "description": desc, **kw}


def I(desc, **kw):
    return {"type": "integer", "description": desc, **kw}


ACCT = S("Account name (optional; default is chosen per task and rotated on FloodWait). See tg_accounts.")
CHAT = S("Chat: @username, t.me link, numeric id, or exact title")
TOOLS = [
    ("tg_accounts", "List configured accounts with cooldown state (no secrets).", {}, []),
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


CHAT_LIST = {"type": "array", "description": "Channels to read: [{key, id, hash, username, title}]; id/hash come from tg_folders, a bare username is resolved once", "maxItems": 15,
             "items": {"type": "object", "properties": {"key": {"type": "string"}, "id": {"type": "integer"}, "hash": {"type": "string"}, "username": {"type": "string"},
                                                        "title": {"type": "string"}}, "required": ["key"]}}
TOOLS += [
    ("tg_folders", "JSON: the account's chat folders with their broadcast channels (id, access hash, username, title, own/admin flag). Read-only.", {}, []),
    ("tg_feed", "JSON: new posts of several channels. min_ids maps each chat key -> last seen post id (only newer posts are returned).",
     {"chats": CHAT_LIST, "min_ids": {"type": "object", "description": "chat key -> last seen post id"},
      "per_chat": I("max posts per channel, default 15"), "since_hours": I("ignore posts older than this, default 24")}, ["chats"]),
]
MEDIA_FROM = {"type": "object", "description": "a source post whose media is used: {id, hash, username, msg}"}
TOOLS.append(("tg_media", "JSON: ordered media of a Telegram post. With key, read that one file as base64.",
              {"media_from": MEDIA_FROM, "key": S("Telegram media ID to download")}, ["media_from"]))
TOOLS.append(("tg_photo", "JSON: the photo of one post as base64 (jpeg, up to 10 MB), or none. Read-only.", {"media_from": MEDIA_FROM}, ["media_from"]))
TOOLS.append(("tg_post", "JSON: ONE post by id (text, links, photo flag, date) from a channel the account can read: a public @username, or a numeric channel id (t.me/c/<id>/<msg>) when the account is a member. Read-only.",
              {"chat": {"type": "object", "description": "{username} or {id, hash?}"}, "msg": I("post id")}, ["chat", "msg"]))
if PUBLISH_ALLOW:
    TOOLS.append(("tg_publish", "WRITE: post a Rich Message (Rich HTML: h1-h3, p, ul/ol, table, blockquote, details, hr, footer) to ONE channel from TG_PUBLISH_CHATS (nothing else). Optional schedule_ts = unix time for a delayed post.",
                  {"chat": S("channel @username or numeric id"), "hash": S("access hash from tg_folders, optional"), "html": S("Rich HTML of the post"),
                   "schedule_ts": I("unix seconds, optional"),
                   "media_items": {"type": "array", "description": "Ordered attachments by Telegram reference or inline data"},
                   "rich_html": S("Rich HTML for a post with media_items"),
                   "cover": S("base64 of the cover picture (jpeg or png), optional; wins over media_from"),
                   "media_from": MEDIA_FROM}, ["chat"]))


TOOLS = [(n, d, p if n == "tg_accounts" else {**p, "account": ACCT}, r) for n, d, p, r in TOOLS]


async def client(name):
    if name not in _clients:
        from telethon import TelegramClient
        from telethon.sessions import StringSession
        acc = pool().accounts[name]
        key = os.environ.get("TG_SESSION_KEY")
        if not key or not os.path.exists(acc["session_file"]):
            raise RuntimeError(f"Session for account {name} is not set up: run tg_login.py --account {name} (see docs/vast-toolkit.md).")
        c = TelegramClient(StringSession(tg_core.load_session(acc["session_file"], key)), acc["api_id"], acc["api_hash"],
                           **tg_core.device_params(),  # same mobile fingerprint as at login
                           proxy=acc["proxy"],  # pinned per account; None only when TG_REQUIRE_PROXY=0
                           flood_sleep_threshold=0)  # never sleep silently inside Telethon: surface FloodWait
        await c.connect()
        if not await c.is_user_authorized():
            raise RuntimeError(f"Session of account {name} expired: re-run tg_login.py --account {name}.")
        _clients[name] = c
    return _clients[name]


async def call(name, coro_factory):
    """Every Telegram API round trip goes through here: per-account rate limit + FloodWait handling."""
    from telethon.errors import FloodWaitError
    pool().limiters[name].acquire()  # blocking sleep is fine: requests are handled one at a time
    try:
        return await coro_factory()
    except FloodWaitError as e:
        raise Flood(e.seconds) from None


async def collect(c, chat, limit, days=None, search=None, offset_id=0, min_id=0):
    since = datetime.now(timezone.utc) - timedelta(days=days) if days else None
    out = []
    # iter_messages fetches in batches of 100; wait_time paces the batches.
    async for m in c.iter_messages(chat if chat else None, limit=limit, search=search, offset_id=offset_id, min_id=min_id, wait_time=float(os.environ.get("TG_MIN_INTERVAL", "1.5"))):
        if since and m.date < since:
            break
        out.append(m)
    return out


def _title_text(title):
    return str(getattr(title, "text", title) or "")


async def folders(c, acct):
    from telethon.tl.functions.messages import GetDialogFiltersRequest
    from telethon.tl.types import InputPeerChannel
    res = await call(acct, lambda: c(GetDialogFiltersRequest()))
    out = []
    for f in getattr(res, "filters", res):
        peers = [p for p in (getattr(f, "include_peers", None) or []) if isinstance(p, InputPeerChannel)]
        if not peers:
            continue
        ents = await call(acct, lambda peers=peers: c.get_entity(peers))  # one batched request per folder
        chans = []
        for p, e in zip(peers, ents if isinstance(ents, list) else [ents]):
            if not getattr(e, "broadcast", False):
                continue
            chans.append({"id": e.id, "hash": str(p.access_hash),  # string: 64-bit values do not survive JSON numbers in JS
                           "username": getattr(e, "username", None) or "", "title": getattr(e, "title", "") or "",
                           "own": bool(getattr(e, "creator", False) or getattr(e, "admin_rights", None))})
        if chans:
            out.append({"title": _title_text(getattr(f, "title", "")), "channels": chans})
    return json.dumps({"folders": out}, ensure_ascii=False)


async def feed(c, acct, a):
    from telethon.tl.types import InputPeerChannel
    per = max(1, min(int(a.get("per_chat") or 15), 30))
    since = datetime.now(timezone.utc) - timedelta(hours=max(1, int(a.get("since_hours") or 24)))
    mins = {str(k): int(v) for k, v in (a.get("min_ids") or {}).items()}
    items, errors, heads, resolved = [], [], {}, {}
    for chat in (a.get("chats") or [])[:15]:
        cid = int(chat.get("id") or 0)
        key = str(chat.get("key") or cid)  # the caller's own handle for this source (id, or u:<username> for manual ones)
        floor = mins.get(key, 0)
        try:
            if chat.get("hash") and cid:
                peer = InputPeerChannel(cid, int(chat["hash"]))
            else:  # username only: resolve once and hand the id/hash back so the next polls skip the lookup
                peer = await call(acct, lambda chat=chat: c.get_input_entity(chat["username"]))
                if isinstance(peer, InputPeerChannel):
                    resolved[key] = {"id": peer.channel_id, "hash": str(peer.access_hash)}
                    chat = {**chat, "id": peer.channel_id}
            ms = await call(acct, lambda peer=peer, floor=floor: collect(c, peer, per, min_id=floor))
            # The poll limit can split an album. Include its caption and all members before advancing.
            if len(ms) == per and getattr(ms[-1], "grouped_id", None):
                seen = {m.id for m in ms}
                ms.extend(m for m in await album_members(c, acct, peer, ms[-1]) if m.id not in seen)
        except Flood:
            raise
        except Exception as e:  # noqa: BLE001  (one broken channel must not hide the others)
            errors.append({"key": key, "error": str(e)[:160]})
            continue
        if ms:
            heads[key] = max(m.id for m in ms)  # the cursor moves past posts that were filtered out too
        for item in tg_core.feed_items((m for m in ms if m.date >= since), chat):
            if item["text"].strip():  # the age limit holds after a pause too, not only on the first read
                items.append({**item, "key": key})
    return json.dumps({"items": items, "errors": errors, "heads": heads, "resolved": resolved}, ensure_ascii=False)


async def album_members(c, acct, peer, msg):
    group = getattr(msg, "grouped_id", None)
    if not group:
        return [msg]
    # A Telegram album has at most ten messages. Ignore adjacent posts from other groups.
    ids = list(range(max(1, msg.id - 9), msg.id + 10))
    nearby = await call(acct, lambda: c.get_messages(peer, ids=ids))
    return sorted([m for m in nearby if getattr(m, "grouped_id", None) == group], key=lambda m: m.id) or [msg]


async def channel_peer(c, acct, chat):
    from telethon.tl.types import InputPeerChannel, PeerChannel
    cid = int(chat.get("id") or 0)
    if chat.get("hash") and cid:
        peer = InputPeerChannel(cid, int(chat["hash"]))
    elif chat.get("username"):
        peer = await call(acct, lambda: c.get_input_entity(chat["username"]))
    elif cid:
        try:
            peer = await call(acct, lambda: c.get_input_entity(PeerChannel(cid)))
        except ValueError:
            raise RuntimeError("This account has no access to that channel (not a member).")
    else:
        raise RuntimeError("Which channel?")
    return peer


async def post_tool(c, acct, a):
    chat = a.get("chat") or {}
    cid = int(chat.get("id") or 0)
    peer = await channel_peer(c, acct, chat)
    msg = await call(acct, lambda: c.get_messages(peer, ids=int(a["msg"])))
    if not msg:
        return json.dumps({"found": False})
    ent = await call(acct, lambda: c.get_entity(peer))
    info = {"id": getattr(ent, "id", cid), "username": getattr(ent, "username", None) or chat.get("username") or "", "title": getattr(ent, "title", "") or ""}
    members = await album_members(c, acct, peer, msg)
    return json.dumps({"found": True, **tg_core.feed_items(members, info)[0]}, ensure_ascii=False)


async def _source_photo(c, acct, src):
    """Bytes of the photo of a source post (an ordinary photo or the first photo of a rich message), or None."""
    if not src:
        return None
    peer = await channel_peer(c, acct, src)
    msg = await call(acct, lambda: c.get_messages(peer, ids=int(src["msg"])))
    if not msg:
        return None
    if getattr(msg, "grouped_id", None):
        members = await album_members(c, acct, peer, msg)
        msg = next((m for m in members if getattr(m, "photo", None)), msg)
    target = msg
    if not getattr(msg, "photo", None):
        photos = getattr(getattr(msg, "rich_message", None), "photos", None) or []
        if not photos:
            return None
        target = photos[0]
    data = await call(acct, lambda: c.download_media(target, bytes))
    return data if data and len(data) <= 10 * 1024 * 1024 else None


async def photo_tool(c, acct, a):
    import base64
    data = await _source_photo(c, acct, a.get("media_from"))
    return json.dumps({"data": base64.b64encode(data).decode() if data else "", "bytes": len(data or b"")})


async def media_message(c, acct, ref):
    peer = await channel_peer(c, acct, ref)
    msg = await call(acct, lambda: c.get_messages(peer, ids=int(ref["msg"])))
    if not msg:
        raise RuntimeError("The Telegram post is unavailable.")
    return msg


def media_object(msg, key, expected=None):
    for kind, obj in tg_core.message_media(msg):
        if obj and str(obj.id) == key and (not expected or kind == expected):
            return kind, obj
    raise RuntimeError("The selected media changed or is unavailable.")


async def media_tool(c, acct, a):
    import base64
    msg = await media_message(c, acct, a["media_from"])
    if not a.get("key"):
        return json.dumps({"items": tg_core.media_info(msg)})
    kind, obj = media_object(msg, a["key"])
    limit = (10 if kind == "photo" else 50) << 20
    if getattr(obj, "size", 0) > limit:
        raise RuntimeError("Too large for Bot API upload.")
    data = await call(acct, lambda: c.download_media(obj, bytes))
    if not data or len(data) > limit:
        raise RuntimeError("The media is empty or too large.")
    return json.dumps({"data": base64.b64encode(data).decode()})


async def inline_media(c, acct, entity, item):
    import base64
    import io
    from telethon import functions, types
    kind = item["type"]
    data = base64.b64decode(item["data"], validate=True)
    if not data or len(data) > 20 << 20:
        raise RuntimeError("Invalid media size.")
    photo = kind == "photo"
    mime = item.get("mime") or {"video": "video/mp4", "animation": "video/mp4", "audio": "audio/mpeg",
                                "voice": "audio/ogg"}.get(kind, "application/octet-stream")
    suffix = "jpg" if photo else {"video/mp4": "mp4", "image/gif": "gif", "audio/ogg": "ogg", "audio/mpeg": "mp3"}.get(mime, "bin")
    name = "media." + suffix
    up = await call(acct, lambda: c.upload_file(io.BytesIO(data), file_name=name))
    if photo:
        media = types.InputMediaUploadedPhoto(file=up)
    else:
        attrs = [types.DocumentAttributeFilename(name)]
        duration = int(item.get("duration") or 0)
        if kind in ("video", "animation") and mime != "image/gif":
            attrs.append(types.DocumentAttributeVideo(duration=duration, w=int(item.get("width") or 0),
                                                       h=int(item.get("height") or 0), supports_streaming=True))
        if kind == "animation":
            attrs.append(types.DocumentAttributeAnimated())
        if kind in ("audio", "voice"):
            attrs.append(types.DocumentAttributeAudio(duration=duration, voice=kind == "voice"))
        media = types.InputMediaUploadedDocument(file=up, mime_type=mime, attributes=attrs, nosound_video=kind == "video")
    uploaded = await call(acct, lambda: c(functions.messages.UploadMediaRequest(peer=entity, media=media)))
    return uploaded.photo if photo else uploaded.document


async def rich_files(c, acct, entity, items):
    from telethon import types, utils
    files, messages = [], {}
    for i, item in enumerate(items):
        kind = item["type"]
        if item.get("ref"):
            ref = item["ref"]
            key = (ref.get("id"), ref.get("username"), ref["msg"])
            if key not in messages:
                messages[key] = await media_message(c, acct, ref)
            _, obj = media_object(messages[key], item["key"], kind)
        else:
            obj = await inline_media(c, acct, entity, item)
        if kind == "photo":
            files.append(types.InputRichFilePhoto(id=f"m{i}", photo=utils.get_input_photo(obj)))
        else:
            files.append(types.InputRichFileDocument(id=f"m{i}", document=utils.get_input_document(obj)))
    return files


def _message_id(result):
    for u in getattr(result, "updates", None) or []:
        msg = getattr(u, "message", None)
        if msg is not None and hasattr(msg, "id") and type(u).__name__.startswith("UpdateNew"):
            return msg.id
    raise RuntimeError("Telegram accepted the post but returned no message id.")


def _own_cover(value):
    import base64
    if not value:
        return None
    data = base64.b64decode(value, validate=True)
    if len(data) > 10 * 1024 * 1024 or not (data.startswith(b"\xff\xd8\xff") or data.startswith(b"\x89PNG")):
        raise RuntimeError("The cover is not a jpeg or png picture.")
    return data


async def publish(c, acct, a):
    import io
    import os as _os
    from telethon import functions, types
    from telethon.tl.types import InputPeerChannel
    ref = a["chat"]
    if isinstance(ref, str) and ref.lstrip("-").isdigit():
        ref = int(ref)
    if isinstance(ref, int) and a.get("hash"):
        ref = InputPeerChannel(abs(ref), int(a["hash"]))  # positive channel id + access hash from tg_folders
    entity = await call(acct, lambda: c.get_entity(ref))
    if not tg_core.publish_permitted(PUBLISH_ALLOW, entity.id, getattr(entity, "username", None)):
        raise RuntimeError("This channel is not in TG_PUBLISH_CHATS; publishing refused.")
    items = a.get("media_items") or []
    html = ((a.get("rich_html") if items else a.get("html")) or "").strip()
    if not html or len(html) > 30000:
        raise RuntimeError("Post text is empty or far too long.")
    when = datetime.fromtimestamp(int(a["schedule_ts"]), timezone.utc) if a.get("schedule_ts") else None
    files = await rich_files(c, acct, entity, items)
    data = None if items else _own_cover(a.get("cover")) or await _source_photo(c, acct, a.get("media_from"))
    if data:
        up = await call(acct, lambda: c.upload_file(io.BytesIO(data), file_name="cover.jpg"))
        media = await call(acct, lambda: c(functions.messages.UploadMediaRequest(peer=entity, media=types.InputMediaUploadedPhoto(file=up))))
        ph = media.photo
        files = [types.InputRichFilePhoto(id="cover", photo=types.InputPhoto(id=ph.id, access_hash=ph.access_hash, file_reference=ph.file_reference))]
    elif not items and "tg://photo?id=cover" in html:
        html = html.replace('<img src="tg://photo?id=cover"/>', "")  # a cover that cannot be fetched: the post goes without it
    req = functions.messages.SendMessageRequest(
        peer=entity, message="", random_id=int.from_bytes(_os.urandom(7), "big"), schedule_date=when,
        rich_message=types.InputRichMessageHTML(html=html, files=files))
    result = await call(acct, lambda: c(req))
    mid = _message_id(result)
    sent = next((u.message for u in result.updates if getattr(getattr(u, "message", None), "id", None) == mid), None)
    count = len(tg_core.media_info(sent)) if getattr(sent, "rich_message", None) else None
    return json.dumps({"id": mid, "scheduled": bool(when), "cover": bool(data), "media_count": count,
                       "url": tg_core.post_url(getattr(entity, "username", None), entity.id, mid)})


async def run_tool(name, a, acct):
    cap = lambda v, d, m: max(1, min(int(v or d), m))  # noqa: E731
    c = await client(acct)
    chat = a.get("chat")
    if name == "tg_folders":
        return await folders(c, acct)
    if name == "tg_feed":
        return await feed(c, acct, a)
    if name == "tg_media":
        return await media_tool(c, acct, a)
    if name == "tg_photo":
        return await photo_tool(c, acct, a)
    if name == "tg_post":
        return await post_tool(c, acct, a)
    if name == "tg_publish" and PUBLISH_ALLOW:
        return await publish(c, acct, a)
    if name == "tg_dialogs":
        ds = await call(acct, lambda: c.get_dialogs(limit=cap(a.get("limit"), 30, 100)))
        return "\n".join(f"{d.id}\t{d.name}\tunread={d.unread_count}" for d in ds)
    if name == "tg_read":
        n = cap(a.get("limit"), 30, READ_CAP)
        ms = await call(acct, lambda: collect(c, chat, n, offset_id=int(a.get("offset_id") or 0)))
        rows = [tg_core.short(tg_core.row(m)) for m in ms]
        more = f"\n[older: call tg_read again with offset_id={ms[-1].id}]" if len(ms) == n else ""
        return "\n".join(rows) + more if rows else "No messages."
    if name == "tg_search":
        ms = await call(acct, lambda: collect(c, chat, cap(a.get("limit"), 30, READ_CAP), search=a["query"]))
        return "\n".join(tg_core.short(tg_core.row(m)) for m in ms) or "Nothing found."
    if name == "tg_stats":
        ms = await call(acct, lambda: collect(c, chat, cap(a.get("max_messages"), 1000, STATS_CAP), days=int(a.get("days") or 30)))
        return json.dumps(tg_core.stats(ms), ensure_ascii=False, indent=1)
    if name == "tg_export_csv":
        ms = await call(acct, lambda: collect(c, chat, cap(a.get("max_messages"), 2000, STATS_CAP), days=int(a.get("days") or 30)))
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
        m = await call(acct, lambda: c.send_message(chat, a["text"]))
        return f"Sent message #{m.id}"
    if ALLOW_WRITE and name == "tg_join":
        from telethon.tl.functions.channels import JoinChannelRequest
        await call(acct, lambda: c(JoinChannelRequest(chat)))
        return "Joined."
    raise RuntimeError(f"Unknown tool: {name}")


async def dispatch(name, a):
    """Pick the account (explicit > per task), run the tool, rotate to another account on FloodWait."""
    if name == "tg_accounts":
        return json.dumps(pool().status())
    a = dict(a)
    requested = a.pop("account", None)
    tried = []
    cands = pool().candidates(requested, os.environ.get("AGY_TASK_ID") or os.getcwd())
    if name == "tg_publish":
        cands = cands[:1]  # never post from another account just because the first one is cooling down
    for acct in cands:
        try:
            text = await run_tool(name, a, acct)
            return (f"[account: {acct}]\n" if len(pool().order) > 1 and name not in JSON_TOOLS else "") + text
        except Flood as e:
            pool().flood(acct, e.seconds)
            tried.append(f"{acct} ({e.seconds}s)")
    where = ("FloodWait on: " + ", ".join(tried)) if tried else "all accounts are cooling down"
    raise RuntimeError(f"{where}. Stop requests and try later; see tg_accounts.")


async def handle(m):
    """One JSON-RPC message -> response dict (or None for notifications)."""
    i, method = m.get("id"), m.get("method")
    if i is None:
        return None
    ok = lambda r: {"jsonrpc": "2.0", "id": i, "result": r}  # noqa: E731
    if method == "initialize":
        return ok({"protocolVersion": (m.get("params") or {}).get("protocolVersion", "2024-11-05"),
                   "capabilities": {"tools": {"listChanged": False}}, "serverInfo": {"name": "orbit-telegram-userbot", "version": "1.1.0"}})
    if method == "ping":
        return ok({})
    if method == "tools/list":
        return ok({"tools": [{"name": n, "description": d, "inputSchema": {"type": "object", "properties": p, "required": r, "additionalProperties": False}} for n, d, p, r in TOOLS]})
    if method == "tools/call":
        p = m.get("params") or {}
        try:
            if p.get("name") not in {t[0] for t in TOOLS}:
                raise RuntimeError(f"Unknown tool: {p.get('name')}")
            text = await dispatch(p["name"], p.get("arguments") or {})
            if len(text) > MAX_OUT and p["name"] not in JSON_TOOLS:
                text = text[:MAX_OUT] + f"\n…[truncated {len(text) - MAX_OUT} chars; narrow the request or use tg_export_csv]"
            return ok({"content": [{"type": "text", "text": text}], "isError": False})
        except Exception as e:  # noqa: BLE001  (message only: never echo env/secrets)
            return ok({"content": [{"type": "text", "text": f"Error: {e}"}], "isError": True})
    return {"jsonrpc": "2.0", "id": i, "error": {"code": -32601, "message": "Method not found."}}


async def main_stdio():
    loop = asyncio.get_running_loop()
    while True:
        line = await loop.run_in_executor(None, sys.stdin.readline)
        if not line:
            break
        try:
            r = await handle(json.loads(line))
        except json.JSONDecodeError:
            continue
        if r:
            sys.stdout.write(json.dumps(r) + "\n")
            sys.stdout.flush()


# ---- remote mode: MCP over HTTP (POST /mcp, JSON responses), bearer token, optional TLS ---------
def token_ok(header, token) -> bool:
    return bool(token) and hmac.compare_digest((header or "").encode(), f"Bearer {token}".encode())


def http_server(env=os.environ, call=None, client_timeout=CLIENT_TIMEOUT):
    """The token-protected server. Nothing a client without the token sends may hold or stop it for the others."""
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    token = env.get("TG_MCP_TOKEN", "")
    if len(token) < 24:
        sys.exit("TG_MCP_TOKEN (>= 24 chars) is required for --http")
    host, port = env.get("TG_MCP_HOST", "127.0.0.1"), int(env.get("TG_MCP_PORT", "8765"))
    cert, key = env.get("TG_MCP_CERT"), env.get("TG_MCP_KEY")
    if host not in ("127.0.0.1", "::1", "localhost") and not cert and env.get("TG_MCP_INSECURE") != "1":
        sys.exit("Refusing to listen on a non-loopback address without TLS (set TG_MCP_CERT/TG_MCP_KEY, or terminate TLS in front and set TG_MCP_INSECURE=1).")
    ctx = None
    if cert:
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(cert, key)
    if call is None:
        loop = asyncio.new_event_loop()
        threading.Thread(target=loop.run_forever, daemon=True).start()

        def call(msg):
            return asyncio.run_coroutine_threadsafe(handle(msg), loop).result(timeout=900)
    gate = threading.Lock()  # one Telegram request at a time: keeps per-account pacing honest

    class H(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        timeout = client_timeout

        def log_message(self, *a):  # no access log: nothing sensitive on disk
            pass

        def _send(self, status, body=b"", ctype="application/json"):
            self.send_response(status)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            if self.close_connection:
                self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(body)

        def _refuse(self, status, error):  # the body stays unread, so the connection cannot be reused
            self.close_connection = True
            self._send(status, json.dumps({"error": error}).encode())

        def _allowed(self):  # before the body: a stranger must not make the server wait for or store anything
            if token_ok(self.headers.get("Authorization"), token):
                return True
            self._refuse(401, "unauthorized")
            return False

        def do_POST(self):
            if not self._allowed():
                return None
            if self.path.split("?")[0] != "/mcp":
                return self._refuse(404, "not found")
            length = self.headers.get("Content-Length") or "0"
            if not (length.isascii() and length.isdigit()):  # read(-1) would wait for the end of the connection
                return self._refuse(400, "bad length")
            if int(length) > MAX_BODY:
                return self._refuse(413, "too large")
            try:
                msg = json.loads(self.rfile.read(int(length)))
            except ValueError:
                return self._refuse(400, "bad json")
            with gate:
                resp = call(msg)
            if resp is None:
                return self._send(202)
            return self._send(200, json.dumps(resp).encode())

        def do_GET(self):  # no server-initiated stream
            if self._allowed():
                self._send(405)

        def do_DELETE(self):
            if self._allowed():
                self._send(200)

    class Server(ThreadingHTTPServer):
        def finish_request(self, request, client_address):  # in the thread of this connection
            if ctx is None:
                return super().finish_request(request, client_address)
            # The handshake belongs here: in the accept loop one silent client would block everybody else.
            request.settimeout(client_timeout)
            try:
                request = ctx.wrap_socket(request, server_side=True)
            except OSError:
                return None
            try:
                return super().finish_request(request, client_address)
            finally:
                self.shutdown_request(request)

    return Server((host, port), H)


def serve_http(env=os.environ):
    srv = http_server(env)
    host, port = srv.server_address[:2]
    print(f"userbot MCP listening on {host}:{port} ({'TLS' if env.get('TG_MCP_CERT') else 'plain'})", file=sys.stderr)
    srv.serve_forever()


if __name__ == "__main__":
    if "--http" in sys.argv:
        serve_http()
    else:
        asyncio.run(main_stdio())
