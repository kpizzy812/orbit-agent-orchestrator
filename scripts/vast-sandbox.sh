#!/usr/bin/env bash
# Run a command in a private mount namespace where secrets are not visible, then drop CAP_SYS_ADMIN so the process
# cannot undo it. Usage: vast-sandbox.sh <plan.json> -- <command...>   (plan from sandboxPlan(): keep/readOnly/hideDirs/hideFiles)
set -euo pipefail
PLAN="$1"; shift; [ "${1:-}" = "--" ] && shift
command -v unshare >/dev/null && command -v setpriv >/dev/null || { echo "vast-sandbox: unshare/setpriv missing" >&2; exit 126; }
export PLAN
exec unshare -m --propagation private bash -c '
  set -euo pipefail
  mapfile -t KEEP < <(node -e "for (const p of JSON.parse(require(\"fs\").readFileSync(process.env.PLAN)).keep) console.log(p)")
  mapfile -t DIRS < <(node -e "for (const p of JSON.parse(require(\"fs\").readFileSync(process.env.PLAN)).hideDirs) console.log(p)")
  mapfile -t RO < <(node -e "for (const p of JSON.parse(require(\"fs\").readFileSync(process.env.PLAN)).readOnly || []) console.log(p)")
  mapfile -t FILES < <(node -e "for (const p of JSON.parse(require(\"fs\").readFileSync(process.env.PLAN)).hideFiles) console.log(p)")
  SAVE=$(mktemp -d /run/vast-keep.XXXXXX); i=0
  for k in "${KEEP[@]}" "${RO[@]}"; do mkdir -p "$SAVE/$i"; mount --rbind "$k" "$SAVE/$i"; i=$((i+1)); done
  for d in "${DIRS[@]}"; do mount -t tmpfs -o mode=755 tmpfs "$d"; done
  i=0; for k in "${KEEP[@]}" "${RO[@]}"; do mkdir -p "$k"; mount --rbind "$SAVE/$i" "$k"; i=$((i+1)); done
  for r in "${RO[@]}"; do mount -o remount,bind,ro "$r"; done
  for f in "${FILES[@]}"; do [ -f "$f" ] && mount --bind /dev/null "$f" || true; done
  exec setpriv --bounding-set=-sys_admin,-sys_ptrace,-sys_module --inh-caps=-sys_admin,-sys_ptrace "$@"
' bash "$@"
