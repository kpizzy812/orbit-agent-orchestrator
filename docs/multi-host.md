# Agent sessions on extra hosts

ORBIT can run Claude sessions on other Linux machines when its own server is busy. The design and its limits are in
[specs/multi-host.md](specs/multi-host.md). The feature is off until `ORBIT_HOSTS` and `ORBIT_REMOTE_PROJECTS` are set.

## Which accounts leave this server

Only the accounts in `ORBIT_HOST_<ID>_ACCOUNTS` (default: `default`) are ever sent to a host, whatever
`CLAUDE_SUB_PRIORITY` says. A session pinned to another account, or a moment when the allowed ones are at their limit,
keeps the task on this server.

## Root ssh login without a new account

If the server already reaches the host as root, set `ORBIT_HOST_<ID>_RUN_AS` to a free uid and `_ROOT` to a new absolute
folder. No account is created. Every operation runs under that uid in its own mount namespace, where the folders of
`_HIDE` (default `/root,/home,/data,/srv,/opt,/mnt,/media`) are empty; other processes of the host see no change. Network
services of the host, including those on localhost, stay reachable.

```bash
ORBIT_HOST_ALPHA_ROOT=/var/lib/orbit-runner
ORBIT_HOST_ALPHA_RUN_AS=61234
ORBIT_HOST_ALPHA_HEAVY_CPUS=4           # cores of one heavy session (default: CPUS)
```

## Prepare a host

Do this once per host, as its administrator. Everything lives in the home folder of a separate user; no service is installed.

```bash
# on the host: a user without sudo and without the docker group
# Take a uid no process uses. Containers often run as 1000 or 1001: a runner with the same uid could read their
# environment and stop them.
ps -e -o uid=,gid= | grep -w 61234            # must print nothing
useradd --create-home --uid 61234 --user-group --shell /bin/bash orbit-runner
cd ~orbit-runner && chmod 700 .
install -d -m 700 -o orbit-runner -g orbit-runner .ssh
# put the public key of the ORBIT server into .ssh/authorized_keys (mode 600, same owner)
```

Then add an alias on the ORBIT server, in `~/.ssh/config` of the user the bot runs as:

```
Host alpha-runner
  HostName <address of the host>
  User orbit-runner
```

Connect once by hand (`ssh alpha-runner true`) and compare the host key: ORBIT refuses unknown keys. The host needs
`git`, `python3` and the usual Linux tools.

The runner user can read whatever is world-readable on the host, including the `.env` files of other applications. Check
it before the first run:

```bash
sudo -u orbit-runner find / -xdev -name '.env*' -type f -readable 2>/dev/null   # must print nothing foreign
```

If it prints something, confine the sessions (next section) and leave the permissions of other people's folders alone.
Do not add the user to the `docker` group: that equals root.

## A shared host: the sandbox

`runner/host-sandbox.py` closes everything else from the runner user's own side, without root and without changes to the
host (Linux 6.7 or newer with Landlock, x86_64). Every login with the bot's key goes through it:

```bash
ssh alpha-runner 'mkdir -m 700 -p sandbox && cat > sandbox/enter.py' < runner/host-sandbox.py
# then, in ~orbit-runner/.ssh/authorized_keys, in front of the bot's key (keep a root session open while doing it):
# restrict,port-forwarding,permitopen="127.0.0.1:1",command="/usr/bin/python3 -I <runner home>/sandbox/enter.py" ssh-ed25519 ...
```

`ORBIT_HOST_<ID>_ROOT` must then be `<runner home>/orbit-runner`. Inside, a session can write the runner folder;
read the system folders, `~/tools` and `~/.cache/ms-playwright` of the runner user; use the NVIDIA card. It cannot open
or list anything else (`/data`, `/opt`, `/tmp`, the rest of the home folder, `~/.ssh`), inspect processes of the host or
of other sessions, reach the user's service manager or Docker, or connect to the TCP ports in `BLOCKED_PORTS`; edit that
list for the services of your host. It also gives up every capability, should it ever be started as root. Unix stream sockets are refused, so the full Chrome build does not start: use the
headless shell that Playwright launches by default.

What it does not hide: the existence and size of a file whose path is already known, the command lines of running
processes, UDP, and TCP ports that are not in the list. Root on the host can read a running session's token.

To turn it off, remove the `command=` part of the line in `authorized_keys`.

## Configure

```bash
ORBIT_HOSTS=alpha
ORBIT_REMOTE_PROJECTS=my-project        # or * for all
ORBIT_HOST_ALPHA_SSH=alpha-runner
ORBIT_HOST_ALPHA_MAX_SESSIONS=3
ORBIT_HOST_ALPHA_CPUS=4                 # cores for all sessions together
ORBIT_HOST_ALPHA_DISK_MAX=80            # percent used
ORBIT_HOST_ALPHA_MAX_HEAVY=2            # heavy tasks there at once (default 0); the master keeps ORBIT_MAX_HEAVY
CLAUDE_CODE_OAUTH_TOKEN=...             # from `claude setup-token`; accounts with a login folder stay on this server
```

```bash
node scripts/hosts.mjs check            # read-only
node scripts/hosts.mjs install alpha    # claude and node into the runner folder
```

Restart the bot. `/status` lists the hosts with their load and the reason when one takes no work; a running session shows
🖥 and the host. Repeat `install` after an update of the Claude CLI.

Blender and the Playwright browser belong to the runner user. A host where the probe does not find both takes no heavy
task.

## Turn it off

Remove `ORBIT_HOSTS` and restart. Do it when no session is running on a host: work that was not collected yet stays in
`~/orbit-runner/work` there. Deleting the runner user removes everything ORBIT has put on the host.
