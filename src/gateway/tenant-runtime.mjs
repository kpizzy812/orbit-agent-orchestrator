import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { defaultWorktreesRoot } from '../brand.mjs';
import { APP_ROOT } from '../paths.mjs';

// Construct the worker environment from scratch. Never spread a gateway or registry object.
export function tenantEnv(user, setupDomain) {
  const { home, login, telegramId, defaultAgent } = user;
  return {
    HOME: home, USER: login, LOGNAME: login, LANG: 'C.UTF-8',
    PATH: `${home}/.local/bin:/usr/local/bin:/usr/bin:/bin`,
    AGY_WORKER_MODE: '1', OWNER_ID: String(telegramId), DEFAULT_AGENT: defaultAgent,
    PROJECTS_DIR: path.join(home, 'projects'),
    TMPDIR: path.join(home, '.local/share/agy-bot/tmp'),
    XDG_CONFIG_HOME: path.join(home, '.config'), XDG_CACHE_HOME: path.join(home, '.cache'),
    XDG_DATA_HOME: path.join(home, '.local/share'),
    CODEX_HOME: path.join(home, '.codex'), CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
    AGY_WORKTREES_DIR: defaultWorktreesRoot({ HOME: home }),
    AGY_FOREIGN_WORKTREE_SWEEP: '0', CLAUDE_EXTRA_ARGS: '--permission-mode acceptEdits',
    GEMINI_EXTRA_ARGS: '--approval-mode default',
    ...(setupDomain ? { AGY_SETUP_URL: `https://${setupDomain}` } : {}),
  };
}

// Never open tenant-controlled state as root, even for the recovery decision.
// A fixed unprivileged helper returns a single bit, not arbitrary job metadata.
export function needsRecovery(user, run = execFileSync) {
  if (user.admin || !user.uid || !user.gid) throw Error('Expected unprivileged identity');
  try {
    return run(process.execPath, [path.join(APP_ROOT, 'scripts/worker-recovery.mjs')], {
      uid: user.uid, gid: user.gid, cwd: '/', env: { HOME:user.home },
      timeout: 2000, killSignal:'SIGKILL', encoding:'utf8', maxBuffer:64,
      stdio:['ignore','pipe','ignore'],
    }) === '1';
  } catch { return false; }
}

// Send one IPC message. A client can stop its own worker process (same Unix user): the pipe fills up and the send
// callback never comes. timeout 0: wait (the trusted admin worker may be busy for long).
export function deliver(child, message, timeout) {
  return new Promise((resolve, reject) => {
    const timer = timeout ? setTimeout(() => reject(Object.assign(Error('Worker does not read its messages'), { stalled: true })), timeout) : null;
    child.send(message, error => { clearTimeout(timer); if (error) reject(error); else resolve(); });
  });
}

// Keep at most one outstanding readiness request per process. Never dispatch by a
// tenant-supplied ID, and never accept messages from an earlier process incarnation.
export function requestStatus(child, timeout = 4000) {
  let pending;
  return () => {
    if (pending) return pending;
    pending = new Promise((resolve, reject) => {
      const nonce = crypto.randomUUID();
      const failed = () => { clean(); reject(Error('Worker unavailable')); };
      function reply(message) {
        if (message?.type !== 'readiness' || message.nonce !== nonce) return;
        clean();
        resolve(message.status);
      }
      const timer = setTimeout(failed, timeout);
      function clean() {
        clearTimeout(timer);
        child.off('message', reply);
        child.off('exit', failed);
      }
      child.on('message', reply);
      child.once('exit', failed);
      try { child.send({type:'readiness', nonce}, err => { if (err) failed(); }); }
      catch { failed(); }
    }).finally(() => { pending = undefined; });
    return pending;
  };
}
