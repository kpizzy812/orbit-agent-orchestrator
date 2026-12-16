// Compatibility entry point for installs that still start ./bot.mjs (systemd units, agent hooks).
// New installs use the path under src/ shown below.
import './src/bot/bot.mjs';
