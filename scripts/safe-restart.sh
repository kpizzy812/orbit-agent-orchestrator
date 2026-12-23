#!/usr/bin/env bash
set -euo pipefail

# Trigger a fast restart of orbit-gateway.
# Active agent jobs are interrupted, kept in state.json and resumed in the same conversation right
# after restart (set ORBIT_DRAIN_TIMEOUT_MS to let them finish for up to that long first).

UNIT="${ORBIT_GATEWAY_UNIT:-${AGY_GATEWAY_UNIT:-orbit-gateway.service}}"
WAIT=0
if [[ "${1:-}" == "--wait" ]]; then
  WAIT=1
fi

old_pid=$(systemctl show "$UNIT" -p MainPID --value)
if [[ -z "$old_pid" || "$old_pid" == "0" ]]; then
  echo "$UNIT is not running; starting it."
  systemctl start "$UNIT"
  exit 0
fi

echo "Signaling $UNIT (PID $old_pid) to restart; active jobs resume after restart..."
systemctl reload "$UNIT"

if [[ "$WAIT" -eq 0 ]]; then
  echo "Restart signal sent."
  exit 0
fi

while true; do
  cur_pid=$(systemctl show "$UNIT" -p MainPID --value)
  if [[ -n "$cur_pid" && "$cur_pid" != "0" && "$cur_pid" != "$old_pid" ]] && systemctl is-active --quiet "$UNIT"; then
    echo "$UNIT restarted cleanly (new PID $cur_pid)."
    exit 0
  fi
  sleep 2
done
