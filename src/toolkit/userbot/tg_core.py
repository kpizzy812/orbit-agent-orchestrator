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


def task_dir(env=os.environ, cwd=None) -> str:
    """Same folder the Node toolkit uses (src/toolkit/workspace.mjs): <workdir>/<task id>."""
    import hashlib
    import re
    base = env.get("TOOLKIT_WORKDIR") or os.path.join(env.get("HOME", os.path.expanduser("~")), ".local", "share", "agy", "toolkit", "tasks")
    raw = env.get("AGY_TASK_ID") or env.get("TOOLKIT_TASK_ID")
    tid = re.sub(r"[^\w.-]", "_", raw)[:64] if raw else "cwd-" + hashlib.sha1((cwd or os.getcwd()).encode()).hexdigest()[:12]
    return os.path.join(base, tid)
