// One small protected KEY=value file (mode 0600): read, set and remove single keys with an atomic replace.
// Values never leave this module through errors or logs; symlinks are refused.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

function assertSafeTarget(filePath) {
  const dir = path.dirname(filePath);
  try {
    const dirStat = fs.lstatSync(dir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw Object.assign(new Error('unsafe storage directory'), { code: 'ELOOP' });
    }
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  try {
    const fileStat = fs.lstatSync(filePath);
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
      throw Object.assign(new Error('unsafe storage file'), { code: 'ELOOP' });
    }
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
}

function parseLines(text) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  if (lines.length && lines.at(-1) === '') lines.pop();
  return lines;
}

function sanitizeError(err) {
  const code = err?.code || 'EIO';
  const out = new Error(`storage error (${code})`);
  out.code = code;
  return out;
}

export function createEnvFile(target) {
  // null when the file does not exist yet; throws when it is unsafe or unreadable.
  function read() {
    assertSafeTarget(target);
    if (!fs.existsSync(target)) return null;
    const values = Object.create(null);
    for (const line of fs.readFileSync(target, 'utf8').split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      values[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
    }
    return values;
  }

  // value null removes the key. Unrelated lines and comments are kept.
  function update(key, value) {
    try {
      assertSafeTarget(target);
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      const existing = fs.existsSync(target) ? parseLines(fs.readFileSync(target, 'utf8')) : [];
      const keyPattern = new RegExp(`^\\s*${key}\\s*=`);
      const kept = [];
      let replaced = false;
      for (const line of existing) {
        if (keyPattern.test(line)) {
          if (value !== null && !replaced) {
            kept.push(`${key}=${value}`);
            replaced = true;
          }
          continue;
        }
        kept.push(line);
      }
      if (value !== null && !replaced) kept.push(`${key}=${value}`);
      const content = kept.length ? `${kept.join('\n')}\n` : '';
      const tmp = `${target}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
      try {
        fs.writeFileSync(tmp, content, { flag: 'wx', mode: 0o600 });
        fs.chmodSync(tmp, 0o600);
        fs.renameSync(tmp, target);
      } catch (err) {
        try { fs.unlinkSync(tmp); } catch {}
        throw err;
      }
    } catch (err) {
      throw sanitizeError(err);
    }
  }

  return { read, update, exists: () => fs.existsSync(target) };
}
