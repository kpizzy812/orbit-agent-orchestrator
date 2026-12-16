// Compatibility entry point for installs that still start ./gateway.mjs (systemd units, agent hooks).
// New installs use the path under src/ shown below.
import './src/gateway/gateway.mjs';
