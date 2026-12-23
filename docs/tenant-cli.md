# Tenant lifecycle (Linux gateway)

Only a trusted administrator may invite clients. In a private chat, the client gets their numeric ID with `/id`; the configured admin sends `/invite <id>` privately to the bot. Clients then use `/start` or `/setup` privately and complete their own provider browser/code sign-in, including Antigravity. Never ask an operator to sign in as the client or send passwords, tokens, cookies or profile files. The CLI does not collect credentials, install providers or grant admin privileges.

## Operator commands

Run from a trusted installation as root with a clean environment. Use the same `ORBIT_USERS_FILE` as the gateway (CLI default `/etc/agy-bot/users.json`). Set CLIENT_ID to the numeric Telegram ID. Replace the example domain. The lines below are alternatives, not an installation script. Mutations require `--apply`; omitting it is an error, not a dry run.

```sh
node scripts/provision-user.mjs "$CLIENT_ID" --apply
node scripts/provision-user.mjs provision "$CLIENT_ID" --apply --default-agent agy
node scripts/provision-user.mjs configure "$CLIENT_ID" --tma-port 8443 --tma-domain client.example.org --apply
node scripts/provision-user.mjs status
node scripts/provision-user.mjs doctor "$CLIENT_ID"
node scripts/provision-user.mjs deprovision "$CLIENT_ID" --apply
```

- Both provision forms accept `--default-agent agy|claude|codex|gemini` (new account default `agy`) and the optional endpoint pair. Repeating an invite with no conflicting options leaves the account and files untouched. `configure` explicitly changes only the specified settings of an active client. Neither command can reactivate a disabled record.
- `status [ID]` prints selected registry fields as JSON, not runtime health. `doctor [ID]` also reports local passwd identity, primary group, supplementary membership, non-login shell, and directory type/ownership/permission problems. Admin checks cover passwd, home and projects, not client profiles. Diagnostics exit nonzero on errors, never run provider CLIs as root, and do not test provider auth, network reachability, firewall or proxy health. Legacy accounts may need manual review of missing profile directories. Never recursively chown a tenant-controlled tree.
- `deprovision` sets `disabled: true` and is repeatable. It preserves OS accounts, data, identity and endpoint reservations. It does **not** delete files, terminate arbitrary processes, revoke provider sessions, or remove proxy routes. Verify gateway enforcement and handle any additional shutdown or provider revocation separately. The gateway picks up new records and disabled flags at runtime. Changing an existing profile, port or domain revokes access until the next operator-controlled gateway restart. Coordinate changes with the operator.

## Map and host boundaries

Start with `[]` in a root-owned regular file mode `0600` inside a root-owned `0700` directory. Use a canonical absolute path with root-owned, non-writable-by-others ancestors, no symlinks or hard links. First provisioning can create the final directory and file. `deploy/users.example.json` illustrates a **disabled** record only; do not install fictitious accounts. Keep the map and command output private. For invites only, use `ORBIT_INVITER_ID`. The optional trusted root admin must be bootstrapped separately as described in `advanced.md`; schema validation alone cannot authorize root.

Telegram IDs are positive integers. UID, GID, home, Telegram ID, endpoint port and domain are each unique across all records; homes cannot nest. Only admin uses UID/GID 0 and it has no tenant endpoint. An endpoint consists of a numeric port 1024–65535 and a plain ASCII DNS hostname normalized to lowercase, not a URL. Check conflicts with global gateway settings and host listeners separately. This CLI does not configure DNS, TLS, routing, firewall rules or services.

New system accounts use a random login unrelated to Telegram, a private group and a non-login shell. Provisioning creates a fresh `0700` home under `/home`, private `projects`, `.local/share/agy-bot`, `.config`, `.claude`, `.codex` and `.gemini` directories. No skeleton files or admin sessions are copied. The gateway remains responsible for authorization, worker isolation and network policy.

Writers take an exclusive sibling `.lock` directory, validate the entire map and publish a synced temporary file by atomic rename. Lock contention fails closed. After a crash, confirm no writer is active before manually clearing a stale lock. Account creation and map publication are **not** one OS transaction: inspect the map, passwd/group and any reported orphan home before retrying a failed operation. Never reuse a disabled account or remove its OS identity while reserved.
