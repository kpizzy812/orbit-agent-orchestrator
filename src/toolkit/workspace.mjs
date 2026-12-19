// Per-task workspace: own folder, file/report saving, budget (calls, bytes) and wall-clock deadline.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export function taskId(env = process.env, cwd = process.cwd()) {
  const raw = env.AGY_TASK_ID || env.TOOLKIT_TASK_ID;
  if (raw) return String(raw).replace(/[^\w.-]/g, '_').slice(0, 64);
  return 'cwd-' + crypto.createHash('sha1').update(cwd).digest('hex').slice(0, 12);
}

export function createWorkspace(env = process.env, cwd = process.cwd(), now = Date.now) {
  const base = env.TOOLKIT_WORKDIR || path.join(env.HOME || os.homedir(), '.local', 'share', 'agy', 'toolkit', 'tasks');
  const id = taskId(env, cwd);
  const dir = path.join(base, id);
  const limits = {
    maxCalls: Number(env.TOOLKIT_MAX_CALLS) || 300,
    maxBytes: Number(env.TOOLKIT_MAX_BYTES) || 200 * 1024 * 1024,
    timeoutMs: (Number(env.TOOLKIT_TASK_TIMEOUT_MIN) || 120) * 60000,
  };
  const started = now();
  const used = { calls: 0, bytes: 0 };
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  function safe(rel) {
    if (typeof rel !== 'string' || !rel || path.isAbsolute(rel)) throw new Error('Use a relative path inside the task folder.');
    const p = path.resolve(dir, rel);
    if (p !== dir && !p.startsWith(dir + path.sep)) throw new Error('Path escapes the task folder.');
    return p;
  }
  return {
    dir, id, limits, used,
    // Count one tool call; throws once the budget or time is gone, with a message the model can act on.
    charge(bytes = 0) {
      if (now() - started > limits.timeoutMs) throw new Error(`Task time limit (${limits.timeoutMs / 60000} min) reached. Stop and report what you have.`);
      if (used.calls >= limits.maxCalls) throw new Error(`Tool call budget (${limits.maxCalls}) exhausted. Stop and report what you have.`);
      if (used.bytes + bytes > limits.maxBytes) throw new Error('Data budget exhausted. Stop and report what you have.');
      used.calls++; used.bytes += bytes;
    },
    save(rel, content) {
      const p = safe(rel);
      if (Buffer.byteLength(content) > 20 * 1024 * 1024) throw new Error('File is too large (limit 20 MB).');
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, content);
      return p;
    },
    read(rel, offset = 0, size = 6000) {
      const text = fs.readFileSync(safe(rel), 'utf8');
      return { text: text.slice(offset, offset + size), total: text.length };
    },
    list() {
      const out = [];
      (function walk(d, prefix) {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const rel = prefix + e.name;
          if (e.isDirectory()) walk(path.join(d, e.name), rel + '/');
          else out.push({ path: rel, bytes: fs.statSync(path.join(d, e.name)).size });
          if (out.length >= 200) return;
        }
      })(dir, '');
      return out;
    },
    status() {
      return { dir, id, calls: `${used.calls}/${limits.maxCalls}`, minutesLeft: Math.max(0, Math.round((limits.timeoutMs - (now() - started)) / 60000)) };
    },
  };
}
