#!/usr/bin/env bash
# Host side of remote agent sessions (docs/specs/multi-host.md). The master sends this file with every SSH call:
#   ssh <alias> bash -c '<this file>' orbit-host <op> <root> [args...]
# It writes only below <root> and leaves nothing running.
set -u
umask 077
export LC_ALL=C GIT_TERMINAL_PROMPT=0
op=${1:-} root=${2:-}
shift 2 || exit 64
case $root in /*) ;; *) root=$HOME/$root ;; esac

die() { printf 'orbit-host: %s\n' "$1" >&2; exit "${2:-70}"; }
name_ok() { [[ $1 =~ ^[A-Za-z0-9][A-Za-z0-9-]{0,63}$ ]] || die "bad name" 64; }

# Must stay identical to SNAPSHOT in src/remote/git-sync.mjs: the same content gives the same commit id on both sides.
snapshot() { # <checkout>
  local idx tree head
  cd "$1" || return 1
  idx=$(mktemp "$root/run/index.XXXXXX") || return 1
  cp -p "$(git rev-parse --git-path index)" "$idx" 2>/dev/null || rm -f "$idx"
  GIT_INDEX_FILE=$idx git add -A . >/dev/null 2>&1 && tree=$(GIT_INDEX_FILE=$idx git write-tree)
  local ok=$?
  rm -f "$idx" "$idx.lock"
  [ $ok = 0 ] && head=$(git rev-parse --verify -q HEAD) || return 1
  GIT_AUTHOR_NAME=orbit GIT_AUTHOR_EMAIL=orbit@localhost GIT_AUTHOR_DATE='2001-01-01T00:00:00Z' \
  GIT_COMMITTER_NAME=orbit GIT_COMMITTER_EMAIL=orbit@localhost GIT_COMMITTER_DATE='2001-01-01T00:00:00Z' \
    git commit-tree "$tree" -p "$head" -m 'orbit workspace snapshot'
}
state_of() { # <checkout>
  local s; s=$(snapshot "$1") || die "cannot read the session checkout"
  cd "$1" || exit 70
  git update-ref refs/orbit/out/state "$s"
  printf 'snapshot=%s\nbranch=%s\n' "$s" "$(git symbolic-ref -q --short HEAD)"
}

# Everything the job started, even what left its process group.
marked() { grep -lzx "ORBIT_REMOTE_JOB=$1" /proc/[0-9]*/environ 2>/dev/null | cut -d/ -f3; }
end_job() { # <pid> <job>
  local p i
  kill -TERM -- "-$1" 2>/dev/null
  for p in $(marked "$2"); do kill -TERM "$p" 2>/dev/null; done
  for i in 1 2 3 4 5 6; do [ -z "$(marked "$2")" ] && return; sleep 0.5; done
  kill -KILL -- "-$1" 2>/dev/null
  for p in $(marked "$2"); do kill -KILL "$p" 2>/dev/null; done
}

case $op in
probe)
  # Read-only: creates nothing.
  printf 'uid=%s\ncores=%s\nload=%s\n' "$(id -u)" "$(nproc)" "$(cut -d' ' -f1 /proc/loadavg)"
  awk '/^MemAvailable:/ {printf "memMb=%d\n", $2/1024}' /proc/meminfo
  at=$root; [ -d "$at" ] || at=$HOME
  df -Pk "$at" | awk 'NR==2 {printf "diskPct=%d\ndiskFreeMb=%d\n", $5, $4/1024}'
  missing=
  for c in git python3 flock taskset timeout setsid mkfifo base64; do command -v "$c" >/dev/null || missing="$missing $c"; done
  [ -x "$root/bin/claude" ] || missing="$missing claude"
  printf 'missing=%s\nroot=%s\n' "${missing# }" "$root"
  [ -x "$root/bin/claude" ] && printf 'claude=%s\n' "$("$root/bin/claude" --version 2>/dev/null | head -1)"
  exit 0 ;;

open) # <project> <key> <job> [keys of removed worktrees...]
  project=$1 key=$2 job=$3; shift 3
  for n in "$project" "$key" "$job" "$@"; do name_ok "$n"; done
  mkdir -p "$root"/{repos,work,run,locks,claude} "$root/run/$job" || die "cannot write to the runner folder"
  for n in "$@"; do rm -rf -- "${root:?}/work/$n"; done
  # Remains of runs whose collection never came. A held lock means the run is still alive.
  find "$root/run" "$root/locks" -mindepth 1 -maxdepth 1 -mtime +2 -printf '%f\n' 2>/dev/null | sort -u | while IFS= read -r n; do
    [ "$n" != "$job" ] && flock -n "$root/locks/$n" true && rm -rf -- "${root:?}/run/$n" "${root:?}/locks/$n"
  done
  repo=$root/repos/$project.git
  [ -d "$repo" ] || { git init -q --bare "$repo.$job" && mv -T "$repo.$job" "$repo" 2>/dev/null || [ -d "$repo" ] || die "cannot create the repository"; }
  [ -e "$root/work/$key/.git" ] && state_of "$root/work/$key"
  exit 0 ;;

prepare) # <project> <key> <branch> <snapshot> <author name> <author email>
  project=$1 key=$2 branch=$3 snap=$4
  name_ok "$project"; name_ok "$key"
  repo=$root/repos/$project.git wt=$root/work/$key
  if [ ! -e "$wt/.git" ]; then
    rm -rf -- "$wt"
    git clone -q --shared --no-checkout "$repo" "$wt" 2>/dev/null || die "cannot create the session checkout"
    cd "$wt" && git remote remove origin
  fi
  cd "$wt" || exit 70
  [ -n "$5" ] && git config user.name "$5"
  [ -n "$6" ] && git config user.email "$6"
  rm -f .git/index.lock
  rm -rf .git/rebase-merge .git/rebase-apply .git/MERGE_HEAD .git/CHERRY_PICK_HEAD .git/REVERT_HEAD
  git fetch -q --no-tags "$repo" "+refs/orbit/in/$key:refs/orbit/in/state" '+refs/remotes/origin/*:refs/remotes/origin/*' || die "cannot read the sent state"
  [ "$(git rev-parse refs/orbit/in/state)" = "$snap" ] || die "the sent state does not match"
  # Files known to git become exactly the snapshot; ignored files (dependencies, build output) stay for the next run.
  git add -A . >/dev/null 2>&1
  git update-ref --no-deref HEAD "$snap^" && git read-tree --reset -u "$snap" || die "cannot check out the sent state"
  git for-each-ref --format='delete %(refname)' refs/heads | git update-ref --stdin
  git update-ref "refs/heads/$branch" "$snap^" && git symbolic-ref HEAD "refs/heads/$branch" && git reset -q || die "cannot select the branch"
  printf 'cwd=%s\n' "$wt" ;;

run) # <key> <job> <cores> <hours>
  key=$1 job=$2 cores=$3 hours=$4
  name_ok "$key"; name_ok "$job"
  run=$root/run/$job
  exec 7>"$root/locks/$job"; flock -n 7 || die "the job is already running"
  mkfifo "$run/in" && mkdir -p "$run/tmp" && cd "$root/work/$key" || die "the session checkout is missing"
  # The last cores of the host, the same set for every session: together they cannot use more than the limit.
  total=$(nproc); [ "$cores" -lt "$total" ] || cores=$total
  printf 'ORBIT-READY\n'
  # The agent starts only after the master has sent its command, so a failed start can be repeated elsewhere.
  IFS= read -r -t 30 env64 && IFS= read -r -t 30 argv64 || exit 75
  mapfile -d '' -t envs < <(base64 -d <<<"$env64")
  mapfile -d '' -t argv < <(base64 -d <<<"$argv64")
  unset env64 argv64
  exec 3<&0
  (
    exec 3<&- 7>&-
    # `export` is a shell builtin: the values never appear in a command line.
    for e in "${envs[@]}"; do export "${e?}"; done
    export ORBIT_REMOTE_JOB=$job TMPDIR=$run/tmp CLAUDE_CONFIG_DIR=$root/claude
    export PATH=$root/bin:$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin
    exec setsid ionice -c 3 nice -n 10 taskset -c "$((total - cores))-$((total - 1))" \
      timeout -k 10 "${hours}h" "$root/bin/claude" "${argv[@]}" <"$run/in"
  ) &
  pid=$!
  unset envs
  (
    trap '' PIPE
    exec 7>&- 8>"$run/in"
    while IFS= read -r -t "${ORBIT_SILENCE_SEC:-45}" line; do
      case $line in D*) printf '%s\n' "${line:1}" >&8 ;; E) exec 8>&- ;; esac
    done
    end_job "$pid" "$job"
  ) <&3 >/dev/null 2>&1 &
  feeder=$!
  wait "$pid"; code=$?
  kill "$feeder" 2>/dev/null
  [ $code = 124 ] && printf 'orbit-host: the time limit of %s h was reached\n' "$hours" >&2
  end_job "$pid" "$job"
  rm -rf -- "$run"
  exit $code ;;

collect) # <key> <job>
  name_ok "$1"; name_ok "$2"
  exec 7>"$root/locks/$2"; flock -w 30 7 || die "the session is still running"
  rm -f "$root/locks/$2"
  rm -rf -- "${root:?}/run/$2"
  state_of "$root/work/$1" ;;

transcript) # <session id>
  [[ $1 =~ ^[A-Za-z0-9-]{8,64}$ ]] || die "bad session id" 64
  for f in "$root"/claude/projects/*/"$1.jsonl"; do [ -f "$f" ] && { gzip -c "$f"; exit; }; done
  exit 66 ;;

file) # <key> <path inside the checkout>
  name_ok "$1"
  wt=$(realpath -e "$root/work/$1") && f=$(realpath -e "$wt/$2") || exit 66
  case $f in "$wt"/*) ;; *) exit 77 ;; esac
  [ -f "$f" ] && [ "$(stat -c %s "$f")" -le $((45 * 1024 * 1024)) ] || exit 77
  cat -- "$f" ;;

install) # stdin: the claude binary
  mkdir -p "$root/bin" && tmp=$(mktemp "$root/bin/.claude.XXXXXX") || die "cannot write to the runner folder"
  cat >"$tmp" && chmod 700 "$tmp" && "$tmp" --version && mv -T "$tmp" "$root/bin/claude" || { rm -f "$tmp"; die "the binary does not run on this host"; } ;;
*) die "unknown operation" 64 ;;
esac
