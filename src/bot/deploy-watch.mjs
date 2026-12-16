import fs from 'node:fs';
import path from 'node:path';

// `gh run view` only works inside a GitHub repo checkout (or with -R). Pick the first candidate
// directory that is a git work tree; the project dir may be the plain projects root.
export function isGitDir(dir, fsApi = fs) {
  try { return Boolean(dir) && fsApi.existsSync(path.join(dir, '.git')); } catch { return false; }
}

export function ghRunCwd(candidates, { fsApi = fs } = {}) {
  for (const dir of candidates) if (dir && isGitDir(dir, fsApi)) return dir;
  return null;
}

export function ghRunArgs(watch) {
  const args = ['run', 'view', watch.target, '--json', 'status,conclusion'];
  if (watch.repo) args.splice(3, 0, '-R', watch.repo);
  return args;
}

// Failing watches back off (20s → 5min) and log once per streak instead of every tick.
export function watchBackoff(watch, now = Date.now()) {
  const n = Math.min((watch.failures || 0) + 1, 8);
  return { failures: n, retryAt: now + Math.min(300000, 20000 * 2 ** (n - 1)), logIt: n === 1 || n % 5 === 0 };
}
