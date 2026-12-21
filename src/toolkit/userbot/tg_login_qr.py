#!/usr/bin/env python3
"""QR login for the userbot (Telegram -> Settings -> Devices -> Link Desktop Device).

    set -a; . ~/.config/agy-toolkit/tg.env; set +a
    python3 tg_login_qr.py --qr-dir DIR [--minutes 5] [--account NAME]

Runs through the account's proxy with the mobile fingerprint from tg_core.device_params().
Writes DIR/qr.png (refreshed every ~30 s) and DIR/status ("QR <n>", "PASSWORD", "OK <name>", "EXPIRED").
The cloud password (2FA) is never asked in chat: put it into the one-shot file DIR/2fa (read once, then deleted).
The session is saved Fernet-encrypted (mode 0600) to the account's session_file.
"""
import asyncio
import datetime as dt
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import tg_core  # noqa: E402


def arg(name, default=None):
    return sys.argv[sys.argv.index(name) + 1] if name in sys.argv else default


async def main() -> None:
    import qrcode
    from telethon import TelegramClient, errors
    from telethon.sessions import StringSession
    qr_dir = arg("--qr-dir")
    if not qr_dir:
        sys.exit("--qr-dir is required")
    os.makedirs(qr_dir, mode=0o700, exist_ok=True)
    png, status, pwfile = (os.path.join(qr_dir, n) for n in ("qr.png", "status", "2fa"))

    def st(s):
        with open(status, "w") as f:
            f.write(s + "\n")

    accounts = {a["name"]: a for a in tg_core.load_accounts()}
    acc = accounts.get(arg("--account", "default"))
    if not acc or not acc["proxy"]:
        sys.exit("account not configured or has no proxy (login must go through the proxy)")
    key = os.environ["TG_SESSION_KEY"]
    deadline = dt.datetime.now(dt.timezone.utc) + dt.timedelta(minutes=float(arg("--minutes", 5)))
    c = TelegramClient(StringSession(), acc["api_id"], acc["api_hash"], proxy=acc["proxy"], **tg_core.device_params())
    await c.connect()
    n = 0
    try:
        qr = await c.qr_login()
        while True:
            n += 1
            qrcode.make(qr.url).save(png)
            st(f"QR {n}")
            try:
                await qr.wait(timeout=max(5, (qr.expires - dt.datetime.now(dt.timezone.utc)).total_seconds()))
                break
            except asyncio.TimeoutError:
                if dt.datetime.now(dt.timezone.utc) > deadline:
                    st("EXPIRED")
                    return
                await qr.recreate()
            except errors.SessionPasswordNeededError:
                st("PASSWORD")
                pw_deadline = dt.datetime.now(dt.timezone.utc) + dt.timedelta(minutes=float(arg("--pw-minutes", 10)))
                while not os.path.exists(pwfile):
                    if dt.datetime.now(dt.timezone.utc) > pw_deadline:
                        st("EXPIRED")
                        return
                    await asyncio.sleep(2)
                pw = open(pwfile, encoding="utf-8").read().strip()
                os.remove(pwfile)
                await c.sign_in(password=pw)
                break
        me = await c.get_me()
        tg_core.save_session(c.session.save(), acc["session_file"], key)
        st(f"OK {me.first_name or ''} @{me.username or '-'}")
    finally:
        if os.path.exists(png):
            os.remove(png)
        await c.disconnect()


asyncio.run(main())
