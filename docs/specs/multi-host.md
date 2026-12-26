# Sessions on several hosts

Status: v1, implemented, off until `ORBIT_HOSTS` is set.
Code: `src/remote/*`, `runner/session-host.sh`, `scripts/hosts.mjs`; wiring in `src/bot/bot.mjs`.

## 1. Problem

Every agent session runs on the machine of the bot (the **master**). When its cores or disk run out, no more parallel
work fits, although other machines of the owner stand idle.

## 2. Decisions

1. **The master drives everything over SSH.** A host never connects back, holds no key to the master and no GitHub
   login. Taking over a host gives no shell on the master.
2. **`runner/orbit-runner.mjs` is not reused for this.** It hosts a whole orchestrator of another tenant, talks HTTPS to
   a gateway, has no live stdin and starts one-shot jobs. What is taken from it: bounded reconnect, "a project path never
   leaves its root", presence-only login checks.
3. **Nothing resident on a host.** `runner/session-host.sh` is sent with every SSH call (no version drift, no daemon).
   The host needs `bash`, `git`, `python3`, coreutils/util-linux and the `claude` binary in the runner folder. No Node.
4. **Local is always the fallback.** Any failure before the agent starts means the task runs on the master.
5. **Never as root.** A root SSH login is refused unless `RUN_AS` names a uid: then every operation drops to it, with the
   folders of `HIDE` mounted empty in a private mount namespace.

## 3. Registry (`.env`)

| Key | Default | Meaning |
| --- | --- | --- |
| `ORBIT_HOSTS` | empty = off | ids, comma-separated |
| `ORBIT_REMOTE_PROJECTS` | empty = none | projects that may leave the master, or `*` |
| `ORBIT_HOST_<ID>_SSH` | the id | alias from `~/.ssh/config` |
| `ORBIT_HOST_<ID>_ROOT` | `orbit-runner` | runner folder (absolute, or relative to the remote home) |
| `ORBIT_HOST_<ID>_MAX_SESSIONS` | 2 | sessions at once |
| `ORBIT_HOST_<ID>_CPUS` | 2 | cores shared by **all** sessions of the host (`taskset`, plus `nice`/`ionice`) |
| `ORBIT_HOST_<ID>_DISK_MAX` | 85 | no new session above this disk usage, % |
| `ORBIT_HOST_<ID>_MAX_LOAD` | 0.7 | no new session above this load per core |
| `ORBIT_HOST_<ID>_MIN_FREE_MB` | 4096 | no new session below this available memory |
| `ORBIT_HOST_<ID>_MAX_HOURS` | 12 | hard time limit of one run |
| `ORBIT_HOST_<ID>_MAX_HEAVY` | 0 | delegated and shift heavy tasks on this host at once; `ORBIT_MAX_HEAVY` is the limit of the master |
| `ORBIT_HOST_<ID>_LACKS` | empty | words (`blender,playwright`): a task whose text has one is not placed on this host |

## 4. Placement

*Eligible task*: a Claude session of a listed project in its own linked worktree. These stay on the master: the leader,
voice, private projects, tasks with an owner approval or a read-only scope (they need the master's logins and data),
attachments, submodules, LFS, an unfinished merge/rebase, an account without a token.

*Choice* (`scheduler.mjs`, pure): hosts over a limit are dropped; for the rest and the master
`score = projected load per core + 0.3 × sessions/limit + disk penalty above 70%`. Projected load adds one core for each session started in
the last two minutes, because the load average lags. A host must beat the master by 0.15 (synchronisation is not free).
A **heavy** task (the `heavy` flag or its text) counts as 4 cores, needs load ≤ 75% of the limit, twice the memory and
5 points more free disk.

*Sticky*: a resumed session goes to its host. If that host is unavailable, it continues on the master from the
transcript copied after the previous run; from then on it is a local session.

**Heavy slots are per server.** A delegated or shift task marked heavy starts when the server it can go to has a
slot: the master (`ORBIT_MAX_HEAVY`) or a host (`_MAX_HEAVY`). The queue lets a later task pass one that only the master
may run. A task on the reserve account, with an owner approval or a read-only scope counts on the master only. The last
check is made at the start of the run: if the host refuses or is gone and the master is full, the task waits and tries
again. After a restart the runs are counted as they are placed. The owner's own turns take no slot.

**Order.** A night shift task, and any heavy task that finds the master full, takes the first host of `ORBIT_HOSTS` that
can run it; the master is the last resort.

**Tools** are read by the probe: `blender` (on the PATH or in the runner folder) and `browser` (a Playwright headless
shell of the runner user that starts). A heavy task needs both; the words of a light task add to what it needs, and
`_LACKS` remains as a manual exclusion.

## 5. One run

```
master                                             host
probe  ────────── ssh ───────────────────────────▶ cores, load, memory, disk, tools
open   ────────── ssh ───────────────────────────▶ bare cache + job folder; id of leftover work
snapshot of the worktree (HEAD + uncommitted)
git push ─────────────────────────────────────────▶ bare cache: refs/orbit/in/<key>
prepare ─────────────────────────────────────────▶ session checkout := the snapshot
run    ◀═══ stdin/stdout/stderr, bridge socket ═══▶ claude (setsid, taskset, nice, timeout)
collect ─────────────────────────────────────────▶ snapshot of the result
git fetch ◀─────────────────────────────────────── commits, new branches, uncommitted files
```

* Each session has its own checkout on the host, sharing objects with the bare cache (`clone --shared`, not
  `git worktree`: the branches of parallel sessions must not mix). It has no `origin`, so nothing can be pushed from there.
* **Named bases.** Branches, tags and commits the task (and every further message) mentions, and that exist in the
  repository (committed history only: a commit must be on a branch or tag; history that adds secret-looking files is held
  back, and a task whose own base is held stays on the master), are pushed to `refs/orbit/named/<key>/*` and appear in the session checkout as `refs/orbit/base/*`. The
  first message starts with a line that lists them and what was not found. If a commit does not arrive, the task stays on
  the master; for a running session the line says so. The refs of a session leave the host with its checkout.
* **Base of a new working copy** (also on the master): the one the task names (`Branch: x from y`, `from y <sha>`); else
  the branch of the linked worktree the work continues in, or HEAD when the text says "current branch"; else origin's
  default branch (the local one if it is ahead of it), without origin `main`/`master`, else HEAD.
* Uncommitted files travel as a snapshot commit under `refs/orbit/*`, never on a branch. Ignored files do not travel;
  untracked files that look like secrets (`.env`, keys) are left out.
* The result is applied only if the local worktree is still what was sent. Otherwise nothing is overwritten: the result
  becomes a branch `orbit/remote-…` and the owner is told.
* If the link breaks, the work stays in the checkout on the host and is collected before the next run in that folder.

**Stream.** The `ssh` process takes the place of the local CLI process: the same JSON lines go through the same parser.
`stdin` is framed (`D` data, `E` end, `P` ping).

**Stop and timeouts.** Any end of SSH (stop, restart of the bot, lost network) closes `stdin` on the host, or pings stop
for 45 s; the host then ends the process group and everything marked with the job id: TERM, then KILL after 3 s.
`timeout` is the last resort.

**Bot tools.** The agent's MCP bridge runs **on the master**. The host gets only a per-run Unix socket forwarded by SSH,
so the bridge token never leaves the master. `send_files` fetches the named file from the session checkout.

## 6. One subscription

* The account is chosen by the same pool, so load, limits and the ledger stay in one place.
* A task on the reserve account may leave the master only for a host whose `_ACCOUNTS` lists that account.
* Only a long-lived token (`claude setup-token`: `CLAUDE_CODE_OAUTH_TOKEN` or `CLAUDE_SUB_<ID>_OAUTH_TOKEN`) is used.
  `~/.claude/.credentials.json` is never copied: its refresh token rotates, and two machines would log each other out.
* The token goes through SSH `stdin` after the host reports ready, and into the environment of that one process. It is
  not in arguments, files or logs. It is readable by the runner user and by **root of the host**, so use hosts whose
  root you trust; revoke the token in the account settings if a host is lost.
* SSH runs with `StrictHostKeyChecking=yes`, `BatchMode=yes`, no agent or X11 forwarding.

## 7. Limits of v1

Claude only (Codex keeps a rotating login). User-level Claude settings, skills and MCP servers of the master are not on
the host; the project's own are. No push, deploy or access to master services from a host. `/diff` shows remote edits
only after the run ends.
