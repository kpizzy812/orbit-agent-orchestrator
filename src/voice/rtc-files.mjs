import { chmodSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const dir = fileURLToPath(new URL('./rtc/', import.meta.url));

// The worker runs as an unprivileged user (see run-piper), but a umask-077 deploy
// leaves rtc/ at 700 and the scripts at 600: the process then dies on start with
// "Permission denied" and live audio never connects. Only the public worker
// sources are opened for reading; nothing else in the tree is touched.
export function shareWorkerCode(log = console.warn) {
  try {
    if (statSync(dir).mode & 0o005 ^ 0o005) chmodSync(dir, 0o755);
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.py')) continue;
      const file = dir + name;
      if ((statSync(file).mode & 0o004) === 0) chmodSync(file, 0o644);
    }
  } catch (e) { log(`rtc: cannot make worker readable: ${e.message}`); }
}
