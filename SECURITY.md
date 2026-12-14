# Security policy

## Reporting a vulnerability

Please **do not open a public issue** for security problems. Use GitHub's private reporting instead: **Security → Report a vulnerability** in this repository (https://github.com/kpizzy812/orbit-agent-orchestrator/security/advisories/new). Include:

- the version or commit you tested,
- what an attacker needs (e.g. "a Telegram account that is not the owner", "a tenant runner", "network access to the Mini App"),
- the impact and minimal reproduction steps.

We aim to acknowledge reports within 7 days and to ship a fix or mitigation for confirmed High/Critical issues within 30 days. We are happy to credit you in the changelog unless you prefer otherwise. Never include real tokens, `.env` files or logs with secrets in a report.

## Supported versions

Security fixes go to the latest release on `main`. Older versions are not patched.

## Threat model (short)

Orbit lets an AI coding agent run commands on the server where it is installed. Its job is to make sure that **only the owner** can steer those agents, and that nothing outward-facing happens without the owner's approval.

| Actor | Trusted? | What Orbit enforces |
|---|---|---|
| Owner (`OWNER_ID`) | yes | full control, approves outward actions |
| Other Telegram users, group members | no | every message and button press from anyone else is ignored |
| Content the owner forwards, files, web pages, repositories | no | never parsed as commands; can still prompt-inject the agent, so outward actions need approval |
| Agent CLIs | partially | run with the service user's rights and the permission flags you configure; `send_files` is limited to `PROJECTS_DIR` and refuses secrets |
| Tenants of a shared gateway | no (towards each other) | separate Unix users, per-user IPC scoping, network policy; a trusted-team boundary, not a hostile multi-tenant sandbox |
| Hosted gateway operator | **yes** | a compromised gateway can make agents act on connected VPSs; see [docs/architecture.md](docs/architecture.md#4-threat-model) |

Out of scope: attacks that require the owner's Telegram account or root on the server, model-provider behaviour, and the behaviour of the agent CLIs themselves when you enable their permissive modes.

Hardening checklist for operators: run Orbit as a dedicated non-root user; keep `PROJECTS_DIR` to the projects it needs; keep `.env` at mode `0600` (`npm run doctor` checks it); put the Mini App and any gateway behind a TLS reverse proxy with rate limits; keep Node.js and the agent CLIs updated.
