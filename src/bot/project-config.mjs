import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import path from 'node:path';

const CONFIG_NAME = '.orbit-project.json';
const MAX_BYTES = 4096;
const GITHUB_REPO = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9._-]{1,100}$/;

/** The project's own settings (.orbit-project.json in its main folder), or null. */
export function readProjectConfig(projectDir) {
  if (typeof projectDir !== 'string' || !path.isAbsolute(projectDir)) return null;
  try {
    // Do not follow a config symlink or block on a FIFO in the project folder.
    const fd = openSync(path.join(projectDir, CONFIG_NAME), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > MAX_BYTES) return null;
      const bytes = Buffer.alloc(MAX_BYTES + 1);
      let len = 0;
      while (len < bytes.length) {
        const n = readSync(fd, bytes, len, bytes.length - len, null);
        if (!n) break;
        len += n;
      }
      if (len > MAX_BYTES) return null;
      const config = JSON.parse(bytes.toString('utf8', 0, len));
      return config && typeof config === 'object' && !Array.isArray(config) ? config : null;
    } finally { closeSync(fd); }
  } catch { return null; }
}

function readLinkedRepo(projectDir) {
  const config = readProjectConfig(projectDir);
  const repo = config && Object.hasOwn(config, 'linkedRepo') ? config.linkedRepo : null;
  if (typeof repo !== 'string' || !GITHUB_REPO.test(repo) || /\/(?:\.|\.\.)$|\.git$/i.test(repo)) return null;
  return repo;
}

// Plain paths inside the project only: no patterns, nothing that could reach outside or re-include everything.
const plainPath = (value) => typeof value === 'string' && value.length <= 200 && !/[*?[\]!#\\\x00-\x1f]/.test(value) &&
  !value.startsWith('-') && value.split('/').every((part) => part && part !== '.' && part !== '..' && part !== '.git' && part === part.trim());

/** Folders (or files) new worktrees of this project leave out: {"worktree": {"sparseExclude": ["assets"]}}. */
export function sparseExcludes(projectDir) {
  const list = readProjectConfig(projectDir)?.worktree?.sparseExclude;
  return Array.isArray(list) ? list.map((v) => (typeof v === 'string' ? v.replace(/\/+$/, '') : v)).filter(plainPath).slice(0, 50) : [];
}

// Pass the canonical, already-authorized project directory, never the task checkout.
// This final executor prompt is separate from the task text bound to any approval.
export function appendDelegationProjectContext(prompt, { projectDir, isRepoVisible } = {}) {
  const linkedRepo = readLinkedRepo(projectDir);
  if (!linkedRepo || (isRepoVisible && !isRepoVisible(linkedRepo))) return prompt;
  return `${prompt}\n\n[Orbit project context — from project configuration]\nLinked GitHub repository: ${JSON.stringify(linkedRepo)} (authoritative for this assignment; do not infer a different repository from its text).\nFor code changes, use a separate task branch, not the default or a shared branch. Use the prepared task branch when one was assigned. Only create a local task branch if allowed in the assigned workspace; if it is not safe, report the blocker. This does not authorize another worktree or clone.\nThe repository link is metadata, not permission to access another workspace or to push, merge, publish, or deploy. Existing access, isolation, and approval rules still apply.\n[/Orbit project context]`;
}
