# Orbit public architecture: hosted bot + your own VPS

Two ways to use Orbit: **A) Hosted** (our bot, your VPS runs the agents) and **B) Self-hosted** (everything on your server, see README).

## 1. How hosted tasks run on a user's VPS

| | Outbound runner (chosen) | SSH from the gateway |
|---|---|---|
| Secrets we hold | one revocable token hash | the user's private SSH key (high-value, breach = shell on every client) |
| User firewall | no inbound port, works behind NAT | port 22 open to our IP, key management |
| Revocation | delete token server-side or locally, effective on next poll | user must remove key, we must forget it |
| Streaming/cancel | long-poll + event batches, resumable | PTY over SSH, fragile on reconnect |
| Cost | user installs one small daemon | nothing to install |

**Decision: outbound runner.** `runner/orbit-runner.mjs` (zero dependencies, Node >= 22) makes only outbound HTTPS requests:
`poll` (long-poll for a job, a cancel or the tenant's Telegram updates; updates are acknowledged with `ack` and resent until confirmed), `events` (idempotent, sequence-numbered output batches), `tg` (the hosted orchestrator's Telegram calls), `heartbeat` (with a sanitized status: runner version, agents found/signed in, orchestrator state). It runs the user's own installed CLIs (`claude`, `codex`, `gemini`, `agy`) with the user's own subscriptions, inside a projects directory; project names are validated and symlink escape is blocked. Gateway side: `src/hosted/runner-hub.mjs` (state and routing), `src/hosted/runner-http.mjs` (HTTP), `src/hosted/hosted-bridge.mjs` (Telegram transport for hosted tenants), `src/hosted/runner-gateway.mjs` (entry). Existing `vast-*` remote GPU workers are separate and unchanged.

## 2. Tenant isolation

- Every runner, enrollment code, job and event belongs to one `tenantId`. `submitJob` selects the target only among that tenant's runners; a foreign runner id gets the same `not_found` as an unknown one. `getJob`/`cancelJob` check the tenant. A runner can only poll and report its own jobs.
- Code, files, agent logins and memory stay on the user's VPS. The gateway keeps job metadata and a bounded output buffer only (limits: 64 KiB prompt, 20 queued jobs and 3 runners per tenant, 5000 events per job).
- Bot-side per-tenant state (settings, history, memory) is keyed by tenant and never shared; the owner's orchestrator, projects and memory are not reachable from tenant sessions (see section 5).
- Tests: `test/runner.test.mjs` (cross-tenant routing, poll, report, cancel, revoke).

## 2a. Each user has their own full orchestrator

The orchestrator is on by default for every tenant too: once onboarding is done, the tenant's first message in the private chat connects it with the default agent, unless the tenant explicitly ran `/orchestrator off` (that sets `explicitOff` in the orchestrator state and disables auto-connect; `/orchestrator on` clears it).

Every external user (hosted or self-hosted) gets a complete orchestrator, same code as the owner's: delegation to agents, sessions, timers, memory, SOUL/style, approvals and voice where available. The owner's orchestrator is just one instance with owner config; nothing in the code is owner-specific (SOUL, topics, channels, projects, voices come from env and `data/`).

**Where a tenant's orchestrator runs in hosted mode**

| | On the user's VPS (chosen) | On our server |
|---|---|---|
| LLM turns and tokens | the user's own subscription, so we do not pay for foreign tokens | we pay or must bill, and need the user's credentials |
| Context, memory, SOUL, timers | stay on the user's disk; we cannot read them | stored by us, a shared breach surface |
| Isolation | physical: one machine per user | logical only (UID/process separation on a shared host, see `tenant-security.md`) |
| Availability | timers and long tasks keep running if our gateway is briefly down | depends on us |
| Cost for us | gateway and Telegram transport only | compute and storage per tenant |

**Decision: orchestrator LLM turns, memory, timers and SOUL run on the user's VPS** next to the agents; the hosted bot is a thin Telegram transport plus the runner hub. The runner then also carries orchestrator turns (an orchestrator turn is a job for the user's own agent CLI), and the memory/scheduler/SOUL stores live in the runner host's data dir (`~/.local/share/agy-bot`, mode 0700/0600). Approvals stay with the Telegram user who owns the tenant. Fallback for users without a VPS is the trusted shared-host mode (own Linux user, own HOME and data dir per tenant), which is not a boundary for hostile users.

**How it works (implemented).** The runner starts `src/bot/bot.mjs` from the same code base, in worker mode (`AGY_WORKER_MODE=1`, `OWNER_ID` = the tenant's Telegram ID), as the tenant's user on the tenant's VPS. This is exactly the process a shared-host gateway starts for a local tenant, so the orchestrator is not forked: the IPC channel that local workers use is tunnelled over the runner's outbound HTTPS connection.

```
Telegram ── hosted bot (hosted-bridge) ── runner hub ══ HTTPS (outbound from VPS) ══ runner ── IPC ── src/bot/bot.mjs (orchestrator) ── agent CLIs
            /connect /disconnect /doctor   inbox (memory, ack, TTL)                 orbit-runner    same code as self-hosted     your subscription
```

- Inbound: the bridge accepts only the tenant's private chat, keeps control commands for itself and puts every other update (messages, files, button presses) into the hub inbox of the runner whose orchestrator is running. The inbox is in memory, bounded (100 per runner) and expires after 2 minutes.
- The gateway reserves sequence numbers in blocks in its runner registry. After a restart, it skips the unused numbers so an old acknowledgement cannot remove new updates. Pending messages still disappear on a gateway restart. The registry stores only the numeric upper bound for this purpose.
- Runner 0.2.1 advances the cumulative acknowledgement after a successful IPC send. If the worker is unavailable or the send fails, the runner stops at that update and retries through the gateway. This confirms transport only. A worker crash before processing can still lose the update. Update the gateway first, then the runners.
- Outbound: every Telegram call of the orchestrator arrives at `/v1/runner/tg` and passes `authorizeWorkerRequest`, the same policy as a local worker: the tenant's own private chat only, no topics or other chats, `answerCallbackQuery` only for button presses this tenant made, `getFile` only for files this tenant sent. Rate limited (120 calls/min per runner).
- Approvals: the orchestrator posts the approval card to the tenant's chat; the press goes back to the tenant's orchestrator, which checks the presser is its owner. A press by another user never reaches it.
- Runner side: the orchestrator is restarted with backoff if it exits; after repeated crashes the runner tells the tenant in Telegram and retries later. The app comes from `ORBIT_APP_DIR`, the checkout the runner lives in, or the `app.tar.gz` the installer fetched. Without it the runner still executes agent jobs, and `/doctor` says the orchestrator is disabled.
- Failure messages: no runner (`/connect`), runner offline (name and last contact), orchestrator not running (state and short reason), message expired in the inbox (the runner stopped fetching).

In shared-host and self-hosted mode the same holds already, since each tenant worker has its own HOME-derived data dir and its own orchestrator state.

**Isolation tests** (`test/orchestrator-isolation.test.mjs`): tenant A memory (mission, goals) is absent from tenant B context, tree and files; B cannot list or cancel A's timers; B's SOUL never contains A's SOUL and is seeded from the shipped default; delegated jobs of A reach only A's runner and B's runner gets nothing; a tenant cannot address another runner id (the owner's included); tenant worker data dir derives from its own HOME. Plus `test/runner.test.mjs` for routing, tokens, revocation, inbox delivery and status sanitizing, and `test/hosted-orchestrator.test.mjs` end to end with the real `src/bot/bot.mjs` inside a real runner (only Telegram and the model are fakes): tenant message to the orchestrator on the runner and the answer back to the tenant's chat; the approval loop with a Telegram button (another user's press is ignored; nothing runs before the press); two tenants with separate runners and data dirs, and a runner cannot write to the other tenant's chat, answer its buttons or use topics; clear messages for no runner, offline runner, crashed orchestrator and expired messages; `/connect`, `/doctor`, `/disconnect`; invite-only access.

## 3. Hosted onboarding

1. The operator invites a Telegram ID (`/invite <id>` from `HOSTED_ADMIN_ID`; `/uninvite <id>` removes the tenant and revokes its runners). Others only get their ID on `/start`.
2. `/connect` creates a one-time enrollment code (15 min, single use; a new `/connect` invalidates the previous code). The bot shows `curl -fsSL https://<gateway>/install.sh | ORBIT_ENROLL_CODE=<code> sh` once, never logs it, and deletes the message when the code expires.
3. The script is short and readable: it downloads `runner.mjs` (and `app.tar.gz` if the gateway ships one), exchanges the code for a long-lived token (stored `0600` in `~/.config/orbit-runner`), and installs a user systemd service.
4. `/doctor` in the bot shows each runner: online/offline, runner version, last heartbeat, orchestrator state, and per agent CLI whether it is installed and signed in (presence check only, no credential values leave the VPS). `orbit-runner doctor` shows the same locally.
5. `/disconnect` revokes every runner and pending code of the tenant: the next poll gets 401, the runner kills the orchestrator and agents, deletes its token and exits. Memory, projects and agent logins stay on the VPS.

Operator: `RUNNER_PUBLIC_URL=https://<gateway> RUNNER_PORT=8791 BOT_TOKEN=... HOSTED_ADMIN_ID=<id> node src/hosted/runner-gateway.mjs`, behind a TLS reverse proxy. Optional `RUNNER_APP_BUNDLE` points to a `.tar.gz` of the public export (`node scripts/export-public.mjs <dir> && tar -czf orbit-app.tar.gz --exclude=.git -C <dir> .`), served as `/app.tar.gz`. State on the gateway: `data/runners.json` (token hashes, runner names), `data/hosted-tenants.json` (invited IDs), `data/hosted-offset.json`.

Container: `deploy/Dockerfile.gateway` packages the whole gateway (runner hub, runner HTTP, hosted Telegram transport) for any Docker host or PaaS. Build it from the public repository: it refuses a private tree, and it packs that same tree into the `/app.tar.gz` it serves, reproducibly. The image runs as `node`, listens on `0.0.0.0:8791` (`RUNNER_HOST`/`RUNNER_PORT`), keeps state in `/data` (mount a persistent volume there), answers `GET /healthz` for the platform's health check and exits cleanly on `SIGTERM`. Configuration is environment only, see `deploy/gateway-hosted.env.example`: `RUNNER_PUBLIC_URL` (the https URL users reach; validated at startup because it is pasted into `install.sh` and the `/connect` command), `BOT_TOKEN` (a bot no other process polls) and `HOSTED_ADMIN_ID`. At startup the gateway logs the sha256 of `runner.mjs` and `app.tar.gz`; publish them so users can pin downloads with `ORBIT_RUNNER_SHA256`/`ORBIT_APP_SHA256`. For a single server: `docker compose -f docker-compose.gateway.yml up -d --build` behind your TLS proxy.

Not done yet: signed app bundles and automatic runner updates, Mini App and voice for hosted tenants.

## 4. Threat model

**The gateway sees:** the tenant's Telegram messages and the orchestrator's replies in transit (a short in-memory inbox, never written to disk or logged), prompts and output of direct hosted jobs (short buffer), Telegram identity, runner metadata (name, sanitized status). Note that a sign-in code a user pastes into the chat during agent onboarding also transits the gateway, like any message. **It does not see or store:** the user's files, repositories, SSH keys, CLI logins/subscription tokens, orchestrator memory, timers, SOUL, other env.
**Tokens:** random 256-bit, stored only as SHA-256 on the gateway, compared in constant time; enrollment codes are single-use and expire.
**Revocation:** server-side `revoke` makes the next/active poll fail with 401; the runner kills running agents, wipes its token and exits. Queued jobs are cancelled, running jobs marked `lost`. Locally: `orbit-runner revoke-local` and stop the service.
**Connection loss:** the runner retries with backoff and resends unacknowledged events; a running job is marked `lost` only after 5 minutes without contact.
**If the gateway is compromised, assume code execution on every connected VPS as the runner user.** The attacker can forge any message or button press to the tenant's orchestrator (approvals are Telegram buttons relayed by the gateway), and agents act with the runner user's rights: they can read and write what that user can, run commands and reach the network. A compromised gateway can also serve a modified `install.sh`, `runner.mjs` or app bundle to *new* installs (existing runners do not re-download; pin hashes with `ORBIT_RUNNER_SHA256` / `ORBIT_APP_SHA256`). It never holds SSH keys (none exist) or agent logins, so it has no direct access without going through the runner. Mitigations: run the runner as an unprivileged user, keep agents in their default approval mode, use a dedicated projects directory, revoke and rotate. Self-host if this trust is unacceptable. Remaining weak points to harden: approvals confirmed on the runner side (for example a code shown only on the VPS or a signed Telegram login), signed jobs and app bundles, a hard allowlist of CLI flags, rate limiting at the proxy.

## 5. What stays with the owner only

Not in the open-source export and never given to tenants: the owner's orchestrator and its SOUL/voices/topics/channels, owner projects, memory (`data/`, `docs/memory.md`, scheduler and orchestration notes), `.env`, bot token, tenant map and runner store. These live in env/`data/` (git-ignored) and the export script (`scripts/export-public.mjs`) builds from committed files only and fails if a private marker or secret pattern shows up.

## 6. Publishing the open-source repository

**First publication (once):** `node scripts/export-public.mjs <emptyDirOutsideRepo> --git` builds the public tree from committed files only, replaces the public name placeholders, runs the secret/privacy checks and creates a local repository with one initial commit, no remote and none of the private history.

**Every update after that is an ordinary commit on the existing public history** (no re-uploading an orphan commit, so pull requests and contributions of others survive): in a clean clone of the public repository run `node scripts/export-public.mjs --sync <clone>`. The same checks run first; the export is built in a temporary directory and only then applied. `.orbit-sync.json` in the public repo records the hash of every file at the last sync, which gives a three-way decision per file:

| upstream changed | public repo changed | result |
|---|---|---|
| yes | no | upstream version applied (add, change or delete) |
| no | yes | public version kept (a merged PR) and listed as "changed only in the public repo": port it upstream |
| yes | yes | nothing is applied, the files are listed, exit code 3: merge by hand |
| yes | same content | already identical, manifest updated |

The sync refuses a dirty clone or a clone without the manifest, adds one commit (`Sync from upstream (N files)`, generic author) and never pushes or touches remotes. Creating the GitHub repository and pushing are manual, owner-approved steps. Contribution flow for outside PRs: `CONTRIBUTING.md`, CI in `.github/workflows/ci.yml`.

The public name is set in one place, `scripts/public-repo.json` (`name`, `title`, `description`, `owner`; env overrides `PUBLIC_REPO_NAME`, `PUBLIC_REPO_TITLE`, `PUBLIC_REPO_OWNER`); with an empty `owner` the `repository`/`homepage`/`bugs` fields of `package.json` are omitted rather than guessed.
