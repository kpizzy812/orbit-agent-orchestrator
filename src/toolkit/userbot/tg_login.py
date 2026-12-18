#!/usr/bin/env python3
"""One-time interactive login. Creates the encrypted session file for tg_mcp.py.

    TG_API_ID=... TG_API_HASH=... python3 tg_login.py [--gen-key]

--gen-key prints a new TG_SESSION_KEY (put it in the environment/secret store, NOT in the repository).
"""
import asyncio
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import tg_core  # noqa: E402


async def main() -> None:
    if "--gen-key" in sys.argv:
        from cryptography.fernet import Fernet
        print(Fernet.generate_key().decode())
        return
    from telethon import TelegramClient
    from telethon.sessions import StringSession
    key = os.environ["TG_SESSION_KEY"]
    path = os.environ.get("TG_SESSION_FILE", tg_core.DEFAULT_SESSION)
    async with TelegramClient(StringSession(), int(os.environ["TG_API_ID"]), os.environ["TG_API_HASH"], proxy=tg_core.pick_proxy()) as client:
        await client.start()  # asks for phone, code and 2FA password in the terminal
        tg_core.save_session(client.session.save(), path, key)
    print(f"Session saved (encrypted): {path}")


asyncio.run(main())
