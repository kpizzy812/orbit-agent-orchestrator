"""Telegram userbot core: encrypted session, rate limiting, stats, CSV. Pure logic, no network (easy to test).

Read-only by default. Writes (send/join) exist only when TG_ALLOW_WRITE=1.
Secrets (api hash, session key, session) come from env / an encrypted file outside the repository.
"""
from __future__ import annotations

import csv
import io
import os
import time
from collections import Counter
from datetime import datetime, timezone

DEFAULT_SESSION = os.path.join(os.path.expanduser("~"), ".config", "agy-toolkit", "tg.session.enc")


# ---- encrypted session ------------------------------------------------------------------------
def _fernet(key: str):
    from cryptography.fernet import Fernet
    return Fernet(key.encode())


def save_session(string_session: str, path: str, key: str) -> None:
    os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
    tmp = path + ".tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "wb") as f:
        f.write(_fernet(key).encrypt(string_session.encode()))
    os.replace(tmp, path)


def load_session(path: str, key: str) -> str:
    with open(path, "rb") as f:
        return _fernet(key).decrypt(f.read()).decode()


# ---- rate limiting ----------------------------------------------------------------------------
class RateLimiter:
    """Spaces API calls (min_interval), caps them per minute and honours a FloodWait cooldown."""

    def __init__(self, min_interval=1.0, per_minute=20, clock=time.monotonic, sleep=time.sleep):
        self.min_interval, self.per_minute, self.clock, self.sleep = min_interval, per_minute, clock, sleep
        self.last = None
        self.stamps: list[float] = []
        self.blocked_until = 0.0

    def flood_wait(self, seconds: float) -> None:
        self.blocked_until = max(self.blocked_until, self.clock() + seconds)

    def acquire(self) -> None:
        now = self.clock()
        if now < self.blocked_until:
            raise RuntimeError(f"Telegram asked to wait; cooling down for {int(self.blocked_until - now)}s. Do not retry before that.")
        self.stamps = [s for s in self.stamps if now - s < 60]
        if len(self.stamps) >= self.per_minute:
            raise RuntimeError(f"Local request limit reached ({self.per_minute}/min) to protect the account. Wait a minute.")
        if self.last is not None and now - self.last < self.min_interval:
            self.sleep(self.min_interval - (now - self.last))
        self.last = self.clock()
        self.stamps.append(self.last)


# ---- message helpers (duck-typed: work with Telethon Message and test fakes) --------------------
def reactions_of(msg) -> dict:
    out: dict = {}
    r = getattr(msg, "reactions", None)
    for item in (getattr(r, "results", None) or []):
        reaction = getattr(item, "reaction", None)
        label = getattr(reaction, "emoticon", None) or ("custom" if reaction is not None else "?")
        out[label] = out.get(label, 0) + int(getattr(item, "count", 0) or 0)
    return out


def row(msg) -> dict:
    date = getattr(msg, "date", None)
    text = (getattr(msg, "message", None) or "").replace("\r", "")
    return {
        "id": msg.id,
        "date": date.astimezone(timezone.utc).isoformat() if date else "",
        "views": getattr(msg, "views", None) or 0,
        "forwards": getattr(msg, "forwards", None) or 0,
        "reactions": sum(reactions_of(msg).values()),
        "text": text,
    }


def short(r: dict, n=300) -> str:
    text = r["text"].replace("\n", " ")
    text = text[:n] + ("…" if len(text) > n else "")
    return f"#{r['id']} {r['date'][:16]} views={r['views']} react={r['reactions']} | {text}"


def stats(messages) -> dict:
    rows = [row(m) for m in messages]
    if not rows:
        return {"posts": 0}
    emoji: Counter = Counter()
    for m in messages:
        emoji.update(reactions_of(m))
    views = [r["views"] for r in rows]
    by_hour: Counter = Counter()
    by_day: Counter = Counter()
    for r in rows:
        if r["date"]:
            d = datetime.fromisoformat(r["date"])
            by_hour[d.hour] += 1
            by_day[d.strftime("%a")] += 1
    top = sorted(rows, key=lambda r: r["views"], reverse=True)[:5]
    return {
        "posts": len(rows),
        "from": min(r["date"] for r in rows)[:10], "to": max(r["date"] for r in rows)[:10],
        "views_total": sum(views), "views_avg": round(sum(views) / len(rows), 1), "views_max": max(views),
        "reactions_total": sum(r["reactions"] for r in rows),
        "reactions_avg": round(sum(r["reactions"] for r in rows) / len(rows), 2),
        "forwards_total": sum(r["forwards"] for r in rows),
        "top_reactions": dict(emoji.most_common(8)),
        "posts_by_hour_utc": dict(sorted(by_hour.items())),
        "posts_by_weekday": dict(by_day),
        "top_posts": [short(r, 120) for r in top],
    }


def to_csv(messages) -> str:
    buf = io.StringIO()
    w = csv.DictWriter(buf, fieldnames=["id", "date", "views", "forwards", "reactions", "text"])
    w.writeheader()
    for m in messages:
        r = row(m)
        # Guard against spreadsheet formula injection from channel text.
        if r["text"][:1] in "=+-@":
            r["text"] = "'" + r["text"]
        w.writerow(r)
    return buf.getvalue()


# ---- channel feed helpers (structured reads for the channel assistant) ----------------------------
FEED_TEXT_CAP = 3500


def post_url(username, channel_id, msg_id) -> str:
    """Public link of a channel post: t.me/<username>/<id>, or t.me/c/<id>/<id> for channels without a username."""
    if username:
        return f"https://t.me/{username}/{msg_id}"
    return f"https://t.me/c/{channel_id}/{msg_id}"


def message_links(msg) -> list[str]:
    """http(s) links of a message: hidden text links and visible urls (Telethon resolves UTF-16 offsets for us)."""
    out: list[str] = []
    getter = getattr(msg, "get_entities_text", None)
    pairs = getter() if callable(getter) else []
    for entity, text in pairs:
        url = getattr(entity, "url", None) or (text if type(entity).__name__ == "MessageEntityUrl" else None)
        if url and url.startswith(("http://", "https://")) and url not in out:
            out.append(url)
    # link preview card: the original source often sits only there (x.com post, blog), not in the text
    page = getattr(getattr(msg, "media", None), "webpage", None) or getattr(msg, "web_preview", None)
    for url in (getattr(page, "url", None), getattr(page, "display_url", None)):
        if isinstance(url, str) and url.startswith(("http://", "https://")) and url not in out:
            out.append(url)
            break
    return out[:12]


def rich_parts(msg) -> tuple[str, list[str], bool, bool]:
    """Plain text, links and media flags of a rich message (headings, lists, tables...); empty for an ordinary one."""
    rich = getattr(msg, "rich_message", None)
    if rich is None or not hasattr(rich, "to_dict"):
        return "", [], False, False
    lines: list[str] = []
    links: list[str] = []
    photo = video = False

    def text_of(o) -> str:
        if isinstance(o, dict):
            if o.get("url") and str(o["url"]).startswith(("http://", "https://")) and o["url"] not in links:
                links.append(o["url"])
            if isinstance(o.get("text"), str):
                return o["text"]
            return "".join(text_of(x) for x in (o["texts"] if "texts" in o else [o.get("text")]) if x)
        return ""

    def walk(b):
        nonlocal photo, video
        if isinstance(b, dict):
            kind = b.get("_", "")
            if kind == "PageBlockPhoto":
                photo = True
            if kind == "PageBlockVideo":
                video = True
            if "items" in b or "blocks" in b or "rows" in b:
                for key in ("items", "blocks"):
                    for x in b.get(key, []) or []:
                        walk(x)
                for row in b.get("rows", []) or []:
                    lines.append(" | ".join(text_of(cell) for cell in row.get("cells", [])))
            if kind in ("PageListItemText", "PageListOrderedItemText") or ("text" in b and kind.startswith("PageBlock")):
                t = text_of(b.get("text")).strip()
                if t:
                    lines.append(t)
        elif isinstance(b, list):
            for x in b:
                walk(x)

    walk(rich.to_dict().get("blocks", []))
    return "\n".join(lines), links[:12], photo, video


def message_media(msg):
    """Yield the actual Telegram objects in block order, without link-preview thumbnails."""
    rich = getattr(msg, "rich_message", None)
    if rich:
        photos = {p.id: p for p in getattr(rich, "photos", [])}
        docs = {d.id: d for d in getattr(rich, "documents", [])}

        def visit(block):
            for field in ("photo_id", "video_id", "audio_id", "document_id"):
                key = getattr(block, field, None)
                if key:
                    obj = (photos if field == "photo_id" else docs).get(key)
                    yield ("photo" if field == "photo_id" else document_type(obj), obj)
                    return
            for child in getattr(block, "blocks", None) or getattr(block, "items", None) or []:
                yield from visit(child)

        for block in getattr(rich, "blocks", []):
            yield from visit(block)
        return
    if getattr(getattr(msg, "media", None), "webpage", None):
        return
    for field in ("photo", "gif", "video", "voice", "audio", "document"):
        obj = getattr(msg, field, None)
        if obj:
            kind = document_type(obj) if field == "document" else "animation" if field == "gif" else field
            yield kind, obj
            return


def document_type(doc):
    attrs = {type(a).__name__: a for a in getattr(doc, "attributes", [])}
    if "DocumentAttributeAnimated" in attrs or getattr(doc, "mime_type", "") == "image/gif":
        return "animation"
    if "DocumentAttributeVideo" in attrs:
        return "video"
    if "DocumentAttributeAudio" in attrs:
        return "voice" if attrs["DocumentAttributeAudio"].voice else "audio"
    return "document"


def media_info(msg):
    return [{"type": kind, "msg": msg.id, "key": str(getattr(obj, "id", "")),
             "size": getattr(obj, "size", 0), "mime": getattr(obj, "mime_type", None)}
            for kind, obj in message_media(msg)]


def feed_item(msg, chat: dict) -> dict:
    date = getattr(msg, "date", None)
    text = (getattr(msg, "message", None) or "").replace("\r", "")
    rtext, rlinks, rphoto, rvideo = rich_parts(msg)
    if not text.strip() and rtext:
        text = rtext
    return {
        "chat_id": chat.get("id"), "chat_username": chat.get("username") or "", "chat_title": chat.get("title") or "",
        "id": msg.id, "date": date.astimezone(timezone.utc).isoformat() if date else "",
        "text": text[:FEED_TEXT_CAP], "links": (message_links(msg) + [u for u in rlinks if u not in message_links(msg)])[:12],
        "url": post_url(chat.get("username"), chat.get("id"), msg.id),
        "views": getattr(msg, "views", None) or 0, "forwards": getattr(msg, "forwards", None) or 0,
        "media_items": media_info(msg),
        "has_media": bool(getattr(msg, "media", None)) or rphoto or rvideo, "video": bool(getattr(msg, "video", None)) or rvideo,
        "photo": bool(getattr(msg, "photo", None)) or rphoto, "grouped_id": getattr(msg, "grouped_id", None) or 0,
        "forwarded": bool(getattr(msg, "fwd_from", None)),
    }


def feed_items(messages, chat):
    """Fold albums before dropping captionless messages. Telegram returns the newest member first."""
    albums = {}
    items = []
    for msg in messages:
        item = feed_item(msg, chat)
        group = item["grouped_id"]
        if not group:
            items.append(item)
            continue
        if group not in albums:
            albums[group] = {**item, "media_items": []}
            items.append(albums[group])
        album = albums[group]
        album["media_items"].extend(item["media_items"])
        if item["photo"]:
            album["photo"] = True
            album["photo_msg"] = min(album.get("photo_msg", msg.id), msg.id)
        album["video"] |= item["video"]
        if item["text"].strip() and (not album["text"].strip() or msg.id < album["id"]):
            for key in ("id", "url", "text", "links", "date"):
                album[key] = item[key]
    for album in albums.values():
        album["media_items"].sort(key=lambda entry: entry["msg"])
    return items


def publish_allow(env=os.environ) -> set[str]:
    """TG_PUBLISH_CHATS: comma separated @username or numeric channel ids that the account may post to. Empty = no publishing."""
    out = set()
    for raw in (env.get("TG_PUBLISH_CHATS", "") or "").split(","):
        item = raw.strip().lstrip("@").lower()
        if item:
            out.add(item[4:] if item.startswith("-100") else item)
    return out


def publish_permitted(allow: set[str], entity_id, username) -> bool:
    return bool(allow) and (str(entity_id) in allow or (bool(username) and username.lower() in allow))


# ---- proxy (same sources as the Node side: TOOLKIT_PROXIES / TOOLKIT_PROXY_FILE) ----------------
def pick_proxy(env=os.environ, index=0):
    from urllib.parse import urlparse
    items = [s.strip() for s in (env.get("TOOLKIT_PROXIES", "").replace("\n", ",").split(","))]
    path = env.get("TOOLKIT_PROXY_FILE")
    if path and os.path.exists(path):
        items += [ln.strip() for ln in open(path, encoding="utf8")]
    items = [i for i in items if i and not i.startswith("#") and "://" in i]
    if not items:
        return None
    u = urlparse(items[index % len(items)])
    scheme = "socks5" if u.scheme.startswith("socks5") else "socks4" if u.scheme.startswith("socks4") else "http"
    return (scheme, u.hostname, u.port or (1080 if scheme.startswith("socks") else 8080), True, u.username, u.password)


# ---- device fingerprint -----------------------------------------------------------------------
# One consistent profile of the official Telegram Android client on a real phone. Used for the QR login AND for every
# later connection (tg_mcp), so Telegram sees the same device/app/language set for the whole session lifetime.
# Telethon cannot set lang_pack (it is always empty); everything it can set is below.
DEVICE_PROFILE = {
    "device_model": "samsung SM-S918B",   # Galaxy S23 Ultra
    "system_version": "SDK 34",           # Android 14, the way the official client reports it
    "app_version": "11.5.4 (5258)",       # Telegram for Android
    "lang_code": "en",
    "system_lang_code": "en-US",
}


def device_params() -> dict:
    return dict(DEVICE_PROFILE)


def task_dir(env=os.environ, cwd=None) -> str:
    """Same folder the Node toolkit uses (src/toolkit/workspace.mjs): <workdir>/<task id>."""
    import hashlib
    import re
    base = env.get("TOOLKIT_WORKDIR") or os.path.join(env.get("HOME", os.path.expanduser("~")), ".local", "share", "agy", "toolkit", "tasks")
    raw = env.get("AGY_TASK_ID") or env.get("TOOLKIT_TASK_ID")
    tid = re.sub(r"[^\w.-]", "_", raw)[:64] if raw else "cwd-" + hashlib.sha1((cwd or os.getcwd()).encode()).hexdigest()[:12]
    return os.path.join(base, tid)


# ---- multi-account pool -------------------------------------------------------------------------
import json  # noqa: E402
import re  # noqa: E402
import stat  # noqa: E402
from urllib.parse import urlparse  # noqa: E402

CONFIG_DIR = os.path.join(os.path.expanduser("~"), ".config", "agy-toolkit")
NAME_RE = re.compile(r"^[\w-]{1,32}$")


def parse_proxy(url: str):
    u = urlparse(url)
    if not u.hostname or u.scheme not in ("http", "https", "socks4", "socks4a", "socks5", "socks5h"):
        raise ValueError("bad proxy URL (expected http/https/socks4/socks5)")
    scheme = "socks5" if u.scheme.startswith("socks5") else "socks4" if u.scheme.startswith("socks4") else "http"
    return (scheme, u.hostname, u.port or (1080 if scheme.startswith("socks") else 8080), True, u.username, u.password)


def load_accounts(env=os.environ) -> list[dict]:
    """Accounts from TG_ACCOUNTS_FILE (JSON, outside the repo, mode 0600) or the single-account env variables.

    File format: {"accounts": [{"name": "a1", "api_id": 1, "api_hash": "..." | "api_hash_env": "VAR",
                                "session_file": "optional", "proxy": "socks5://user:pass@host:port"}]}
    A file account must have its own proxy: there is no silent fallback to a direct connection
    (TG_REQUIRE_PROXY=0 relaxes this for a trusted VM)."""
    path = env.get("TG_ACCOUNTS_FILE")
    if not path:
        if not (env.get("TG_API_ID") and env.get("TG_API_HASH")):
            return []
        return [{"name": "default", "api_id": int(env["TG_API_ID"]), "api_hash": env["TG_API_HASH"],
                 "session_file": env.get("TG_SESSION_FILE", DEFAULT_SESSION), "proxy": pick_proxy(env)}]
    if os.stat(path).st_mode & (stat.S_IRWXG | stat.S_IRWXO):
        raise RuntimeError("TG_ACCOUNTS_FILE must be readable by its owner only (chmod 600).")
    with open(path, encoding="utf-8") as f:
        raw = json.load(f).get("accounts") or []
    require = env.get("TG_REQUIRE_PROXY", "1") != "0"
    out, seen = [], set()
    for a in raw:
        name = str(a.get("name", ""))
        if not NAME_RE.match(name) or name in seen:
            raise RuntimeError(f"account name is invalid or duplicated: {name!r}")
        seen.add(name)
        api_hash = a.get("api_hash") or env.get(a.get("api_hash_env", ""), "")
        if not a.get("api_id") or not api_hash:
            raise RuntimeError(f"account {name}: api_id/api_hash missing")
        proxy = None
        if a.get("proxy"):
            try:
                proxy = parse_proxy(a["proxy"])
            except ValueError as e:
                raise RuntimeError(f"account {name}: {e}") from None
        elif require:
            raise RuntimeError(f"account {name}: no proxy set (each account needs its own; TG_REQUIRE_PROXY=0 to allow direct)")
        out.append({"name": name, "api_id": int(a["api_id"]), "api_hash": api_hash, "proxy": proxy,
                    "session_file": a.get("session_file") or os.path.join(CONFIG_DIR, f"tg-{name}.session.enc")})
    return out


class AccountPool:
    """Chooses an account per task and rotates to the next one when Telegram answers FloodWait.

    Each account has its own rate limiter, so limits are per account, and its own pinned proxy."""

    def __init__(self, accounts, limiter_factory, clock=time.monotonic, rotate=True):
        self.accounts = {a["name"]: a for a in accounts}
        self.order = [a["name"] for a in accounts]
        self.limiters = {n: limiter_factory() for n in self.order}
        self.cool = {n: 0.0 for n in self.order}
        self.clock, self.rotate = clock, rotate

    def preferred(self, requested=None, task_key="") -> str:
        if requested:
            if requested not in self.accounts:
                raise RuntimeError(f"unknown account {requested!r}; available: {', '.join(self.order)}")
            return requested
        if not self.order:
            raise RuntimeError("no Telegram accounts configured")
        import hashlib
        return self.order[int(hashlib.sha1(task_key.encode()).hexdigest(), 16) % len(self.order)]  # spreads tasks over accounts

    def candidates(self, requested=None, task_key="") -> list[str]:
        first = self.preferred(requested, task_key)
        names = [first] + ([n for n in self.order if n != first] if self.rotate else [])
        now = self.clock()
        return [n for n in names if self.cool[n] <= now]

    def flood(self, name: str, seconds: float) -> None:
        self.cool[name] = max(self.cool[name], self.clock() + seconds)
        self.limiters[name].flood_wait(seconds)

    def status(self) -> list[dict]:
        now = self.clock()
        return [{"account": n, "proxy_pinned": bool(self.accounts[n]["proxy"]), "cooling_s": max(0, int(self.cool[n] - now))} for n in self.order]
