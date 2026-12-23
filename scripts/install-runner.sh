#!/bin/sh
# One-line install of the Orbit runner on YOUR server (no root needed):
#   curl -fsSL __GATEWAY__/install.sh | ORBIT_ENROLL_CODE=<ENROLLMENT_CODE> sh
# Read this script first: it downloads one file, enrolls, and installs a user systemd service.
# Integrity: everything comes from the gateway over TLS. To pin exact files, set ORBIT_RUNNER_SHA256
# (and ORBIT_APP_SHA256 for the app bundle) to the published hashes; a mismatch aborts the install.
set -eu
umask 077
GATEWAY="__GATEWAY__"
# The code comes in the environment: arguments of a running script are visible to every local user in `ps`.
# An argument still works for older instructions.
ORBIT_ENROLL_CODE="${ORBIT_ENROLL_CODE:-${1:?usage: ORBIT_ENROLL_CODE=<code from /connect> sh install.sh}}"
export ORBIT_ENROLL_CODE
command -v node >/dev/null || { echo "Node.js >= 22 is required"; exit 1; }
# Agents run with the runner's rights. Never as root: create a regular user for Orbit instead.
if [ "$(id -u)" = 0 ] && [ "${ORBIT_ALLOW_ROOT:-}" != 1 ]; then
  echo "Refusing to install as root. Run as a regular user (or set ORBIT_ALLOW_ROOT=1 if you really mean it)."; exit 1
fi
verify() { # verify <file> <expected sha256 or empty>
  [ -z "$2" ] && return 0
  actual=$(sha256sum "$1" | cut -d' ' -f1)
  [ "$actual" = "$2" ] || { echo "Checksum mismatch for $1: refusing to continue"; rm -f "$1"; exit 1; }
}
DIR="${HOME}/.local/share/orbit-runner"
mkdir -p "$DIR"
curl -fsSL --proto '=https,http' "$GATEWAY/runner.mjs" -o "$DIR/orbit-runner.mjs"
verify "$DIR/orbit-runner.mjs" "${ORBIT_RUNNER_SHA256:-}"
# Your orchestrator (same code as the open-source bot) runs here, next to your agents.
if [ -z "${ORBIT_APP_DIR:-}" ] && curl -fsSL "$GATEWAY/app.tar.gz" -o "$DIR/app.tar.gz" 2>/dev/null; then
  verify "$DIR/app.tar.gz" "${ORBIT_APP_SHA256:-}"
  rm -rf "$DIR/app.new" && mkdir -p "$DIR/app.new" && tar -xzf "$DIR/app.tar.gz" -C "$DIR/app.new"
  rm -rf "$DIR/app" && mv "$DIR/app.new" "$DIR/app" && rm -f "$DIR/app.tar.gz"
  echo "Orchestrator app installed in $DIR/app"
elif [ -z "${ORBIT_APP_DIR:-}" ]; then
  echo "This gateway does not ship the orchestrator app: agent jobs only."
  echo "To host your orchestrator: git clone the public Orbit repo and add Environment=ORBIT_APP_DIR=<path> to the service."
fi
node "$DIR/orbit-runner.mjs" enroll "$GATEWAY"
unset ORBIT_ENROLL_CODE
if command -v systemctl >/dev/null && systemctl --user show-environment >/dev/null 2>&1; then
  mkdir -p "$HOME/.config/systemd/user"
  cat > "$HOME/.config/systemd/user/orbit-runner.service" <<UNIT
[Unit]
Description=Orbit runner
After=network-online.target
[Service]
Environment=PATH=$PATH
${ORBIT_APP_DIR:+Environment=ORBIT_APP_DIR=$ORBIT_APP_DIR}
ExecStart=$(command -v node) $DIR/orbit-runner.mjs run
Restart=always
RestartSec=5
UMask=0077
NoNewPrivileges=yes
[Install]
WantedBy=default.target
UNIT
  systemctl --user daemon-reload
  systemctl --user enable --now orbit-runner.service
  echo "Runner started. Check: node $DIR/orbit-runner.mjs doctor"
else
  echo "No user systemd. Start manually: node $DIR/orbit-runner.mjs run"
fi
