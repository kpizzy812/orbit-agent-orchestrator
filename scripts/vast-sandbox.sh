#!/usr/bin/env bash
# Run a command in its own file system view: a read-only system, an empty home, /run, /dev and /tmp of its own, and only
# the folders of the plan. Usage: vast-sandbox.sh <plan.json> -- <command...>   (plan from sandboxPlan() in jail.mjs)
# plan.steps are applied in order: ["hide",dir] ["rw",from,to] ["ro",from,to] ["mask",file]
set -euo pipefail
PLAN="$1"; shift; [ "${1:-}" = "--" ] && shift
for tool in unshare setpriv pivot_root node; do command -v "$tool" >/dev/null || { echo "vast-sandbox: $tool missing" >&2; exit 126; }; done
export PLAN
exec unshare -m --propagation private bash -c '
  set -euo pipefail
  START=$PWD
  STEPS=(); while IFS= read -r -d "" part; do STEPS+=("$part"); done < <(node -e "
    const { steps } = JSON.parse(require(\"fs\").readFileSync(process.env.PLAN));
    for (const [op, from, to = from] of steps) process.stdout.write([op, from, to].join(\"\\0\") + \"\\0\")")
  [ "${#STEPS[@]}" -gt 0 ] || { echo "vast-sandbox: empty plan" >&2; exit 126; }
  RESOLV=$(readlink -f /etc/resolv.conf || true); RESOLV_TEXT=$(cat /etc/resolv.conf 2>/dev/null || true)
  # Only this namespace sees these mounts. Always remount with "bind": without it the host file system itself would change.
  mount -t tmpfs -o mode=755 tmpfs /run
  N=/run/root; mkdir "$N"
  ro() { mount -o remount,bind,ro "$1"; }
  mount --bind / "$N"; ro "$N"
  for d in /usr /usr/local /etc /var /bin /sbin /lib /lib64 /nix; do
    if [ ! -L "$d" ] && mountpoint -q "$d"; then mount --bind "$d" "$N$d"; ro "$N$d"; fi
  done
  mount --bind /proc "$N/proc"; ro "$N/proc"
  mount --bind /sys "$N/sys"; ro "$N/sys"
  # No disks, no other terminals: the usual character devices only.
  mount -t tmpfs -o mode=755,nosuid tmpfs "$N/dev"
  for d in null zero full random urandom tty; do : > "$N/dev/$d"; mount --bind "/dev/$d" "$N/dev/$d"; done
  mkdir "$N/dev/pts" "$N/dev/shm"
  mount -t devpts -o newinstance,ptmxmode=0666,mode=620 devpts "$N/dev/pts"
  mount -t tmpfs -o mode=1777,nosuid,nodev tmpfs "$N/dev/shm"
  ln -s pts/ptmx "$N/dev/ptmx"; ln -s /proc/self/fd "$N/dev/fd"
  for i in 0:stdin 1:stdout 2:stderr; do ln -s "/proc/self/fd/${i%%:*}" "$N/dev/${i#*:}"; done
  mount -t tmpfs -o mode=755 tmpfs "$N/run"
  put() { # put <from> <to>: bind a folder or a single file, creating the place for it inside an emptied folder
    if [ -d "$1" ]; then mkdir -p "$N$2"; else mkdir -p "$(dirname "$N$2")"; [ -e "$N$2" ] || : > "$N$2"; fi
    mount --rbind "$1" "$N$2"
  }
  for ((i = 0; i < ${#STEPS[@]}; i += 3)); do
    from=${STEPS[i+1]}; to=${STEPS[i+2]}
    case ${STEPS[i]} in
      hide) mount -t tmpfs -o mode=755 tmpfs "$N$from" ;;
      rw) put "$from" "$to" ;;
      ro) put "$from" "$to"; ro "$N$to" ;;
      mask) mount --bind /dev/null "$N$from" ;;
      *) echo "vast-sandbox: unknown step" >&2; exit 126 ;;
    esac
  done
  case $RESOLV in /run/*) mkdir -p "$(dirname "$N$RESOLV")"; printf "%s\n" "$RESOLV_TEXT" > "$N$RESOLV" ;; esac
  cd "$N"
  pivot_root . .
  umount -l .
  cd "$START" 2>/dev/null || cd /
  unset PLAN
  # No way back: no mounts, no raw devices, no file handles, no tracing of other processes.
  exec setpriv --bounding-set=-all,+chown,+dac_override,+fowner,+fsetid,+kill,+setgid,+setuid,+net_bind_service --inh-caps=-all --no-new-privs "$@"
' bash "$@"
