// Compatibility entry point for installs that still start ./notify-hook.mjs (systemd units, agent hooks).
// New installs use the path under src/ shown below.
import './src/bot/notify-hook.mjs';
