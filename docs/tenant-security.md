# Shared Orbit: setup and isolation boundaries

A mode for a trusted team on a dedicated Linux machine. The shared bot does not make one client an administrator of another. The gateway and the system administrator remain a shared point of trust. This is **not** container isolation for an untrusted public SaaS.

## Once on the server

Follow the [gateway instructions](advanced.md), not the personal-bot instructions. The code directory, its parents, the unit and the shared binaries must be controlled by root and not writable by clients. First install the CLIs available to everyone, plus `gh`, `script` and `nft`. Check DNS and network restrictions. Use an empty array in the private user map; do not copy the fictional accounts from the example.

In the private `gateway.env`, set `BOT_TOKEN` and `ORBIT_INVITER_ID` (the numeric ID of the trusted invitation administrator). The latter can invite only in a private chat. They do **not** get a shell, a root worker or access to other people's projects. A previously and explicitly registered root administrator can also invite. For the client Mini App, add both parameters or neither:

```dotenv
ORBIT_SETUP_DOMAIN=setup.example.org
ORBIT_SETUP_PORT=8790
```

This is the single checklist address for new clients: an invitation needs no separate subdomain or manual server setup. Configure DNS and an HTTPS proxy to `127.0.0.1:8790`, preserving the original `Host` without a port number and passing `Authorization` through. Do not log authorization headers and do not cache responses. Do not publish the application directory. Do not pass this port or domain to third-party services. If the proxy keeps running while the gateway is stopped, restrict which local processes may take the port or isolate the listeners on a separate host. Without HTTPS and these parameters, the checklist stays available in the chat.

For a client's own address, set the `tmaDomain` and `tmaPort` pair via [configure](tenant-cli.md) and set up a similar proxy. That client is excluded from the shared address. Disabled entries are reserved too. Listeners belong to the gateway, not to the workers. On a conflict the gateway does not start. Opening a new listener or changing an existing profile requires a planned restart by the operator. Invitations to the shared address and access revocation do not require a restart.

## What the client sees

1. Before being invited, `/start`, `/setup` or `/id` in a private chat return only the person's own ID. The administrator verifies the recipient and sends `/invite <ID>` to the bot in a private chat.
2. After the invitation, `/start` and `/setup` show the CLI, sign-in, first project and voice. The Mini App button opens the same steps. Refresh the status after actions in the chat. The Mini App does not accept secrets and does not run commands. When access expires, reopen it from Telegram.
3. Choose an agent. Codex uses the browser and a device code; Antigravity uses a CLI link and, if needed, a return code in the private chat. The flow depends on the CLI version. Claude uses its own setup token; Gemini uses an API key. Only at the corresponding step does the bot try to delete the message before saving. Telegram does not guarantee that copies are destroyed. Do not give a password, 2FA code, bot token or keys to the administrator. A cancelled sign-in can be restarted through `/onboarding`.
4. Choose `/projects`, create a folder or connect GitHub via `/git`. The status shows that setup of the chosen agent is complete, not the subscription term or a billing check. After changing accounts or when authorization expires, repeat `/onboarding`.
5. The client Mini App is only a checklist. The shared gateway does not pass the administrator's Groq/Fish keys, voice profiles and RTC settings to workers. The voice section states this limitation; for Piper/Fish/Groq and the full Mini App, use [personal mode](../README.md). Text tasks do not depend on voice.

## Audit and measures taken

| Earlier gap | Control and verification |
|---|---|
| The Linux username contained the Telegram ID; a repeated run and concurrent changes to the map could conflict | Random login, a separate group, closed directories, atomic update under a lock. A repeated call does not replace the profile. Checks: `test/tenant-registry.test.mjs`. |
| Map permissions were not checked along the whole path, and a duplicate GID, overlapping homes and conflicting addresses were not rejected | The validator checks the schema, the map's ancestors, UID/GID, paths and address reservations. `doctor` checks the specific OS account without running its programs as root. |
| The gateway opened state from the client's HOME with root rights | The recovery check runs under the client's UID/GID with a minimal environment and returns a single bit. The worker itself gets a separate HOME, projects, service data, temporary directory, Git/CLI profiles and socket. |
| Changing the map did not revoke IPC access that was already active | Before handling an update, a Telegram call or a status response, the gateway re-checks the map. When idle it checks every two seconds. On revocation it removes the route, cancels requests and stops the client's process group. It does not delete the account or history. |
| Enabling a personal Mini App for a client would have required handing out the bot secret | The Telegram signature is verified in the gateway with a 15-minute lifetime; the domain, ID and profile freshness are checked. Only a readiness request with a random identifier goes to the worker. A fixed set of flags comes back. Chats, paths and initData are not proxied. Checks: `test/tenant-runtime.test.mjs`. |
| Some sign-in paths allowed finishing setup without a profile, and commands could be mistakenly saved as a secret | Verification of CLI sign-in or of personal credentials, separate handling of commands, and a checklist without secrets. |

## Operation and limitations

- Before updating, check `status` and `doctor`, owners, permissions, the existence of system accounts and the list of map fields. Old directories are not fixed recursively. Remove unknown fields from the private map after taking a backup. Do not delete rows by hand to reassign a UID.
- Revoking access does not cancel an already delivered message, does not guarantee stopping processes that have detached, does not revoke OAuth at the provider and does not destroy data. Check processes and revoke sessions separately. Network rules keep restricting old UIDs. A corrupted map blocks access until it is fixed.
- A client can read every file available to their UID, including their own keys. A shared kernel keeps the risks of local services, Unix sockets, shared files, resource exhaustion and shared Telegram limits. Untrusted clients need separate VMs or isolated containers with quotas and a network policy. Check proxy permissions and Web App permissions before going into production.
- `npm run privacy` is part of the test suite via `test/privacy-lint.test.mjs`. It is a heuristic for sources and examples, not a scanner of history, binary files or local configs. Check the release snapshot separately.
