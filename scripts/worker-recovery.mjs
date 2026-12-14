// Executed only after dropping privileges, never parse a client's state in the gateway.
import fs from 'node:fs';
import path from 'node:path';
import { recoveryEntries } from '../src/gateway/gateway-policy.mjs';

if (process.getuid() === 0 || process.getgid() === 0) process.exit(1);
const file = path.join(process.env.HOME, '.local/share/agy-bot/state.json');
try {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  const st = fs.fstatSync(fd);
  if (!st.isFile() || st.uid !== process.getuid() || st.size > 32 * 1024 * 1024) process.exit(1);
  const state = JSON.parse(fs.readFileSync(fd,'utf8'));
  if (recoveryEntries(state, false).length) process.stdout.write('1');
} catch { process.exitCode = 1; }
