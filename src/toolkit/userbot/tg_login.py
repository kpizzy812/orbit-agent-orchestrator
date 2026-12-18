#!/usr/bin/env python3
"""One-time interactive login. Creates the encrypted session file for tg_mcp.py.

    TG_SESSION_KEY=... [TG_ACCOUNTS_FILE=... | TG_API_ID=... TG_API_HASH=...] python3 tg_login.py [--account NAME] [--gen-key]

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
    accounts = {a["name"]: a for a in tg_core.load_accounts()}
    want = sys.argv[sys.argv.index("--account") + 1] if "--account" in sys.argv else "default"
    if want not in accounts:
        sys.exit(f"unknown account {want!r}; configured: {', '.join(accounts) or 'none'}")
    acc = accounts[want]
    # Log in through the account's own proxy: the first login must not come from another IP.
    async with TelegramClient(StringSession(), acc["api_id"], acc["api_hash"], proxy=acc["proxy"]) as client:
        await client.start()  # asks for phone, code and 2FA password in the terminal
        tg_core.save_session(client.session.save(), acc["session_file"], key)
    print(f"Session saved (encrypted): {acc['session_file']}")


asyncio.run(main())
