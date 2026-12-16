import { chmodSync, existsSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = fileURLToPath(new URL('./rtc/', import.meta.url));

// The worker runs as an unprivileged user (see run-piper), but a umask-077 deploy
// leaves rtc/ at 700 and the scripts at 600: the process then dies on start with
// "Permission denied" and live audio never connects. Only the public worker
// sources are opened for reading; nothing else in the tree is touched.
export function shareWorkerCode(log = console.warn, rtcDir = dir) {
  try {
    // The worker runs as an unprivileged user, so every directory above it must also be traversable (x only: the
    // other users still cannot list or read the source tree). A checkout made with umask 077 has src/ and src/voice/ at 700.
    for (let up = dirname(rtcDir.replace(/\/$/, '')); up !== dirname(up) && !existsSync(join(up, 'package.json')); up = dirname(up)) {
      if ((statSync(up).mode & 0o001) === 0) chmodSync(up, statSync(up).mode | 0o001);
    }
    if (statSync(rtcDir).mode & 0o005 ^ 0o005) chmodSync(rtcDir, 0o755);
    for (const name of readdirSync(rtcDir)) {
      if (!name.endsWith('.py')) continue;
      const file = join(rtcDir, name);
      if ((statSync(file).mode & 0o004) === 0) chmodSync(file, 0o644);
    }
  } catch (e) { log(`rtc: cannot make worker readable: ${e.message}`); }
}
