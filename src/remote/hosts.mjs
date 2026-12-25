// Registry of extra machines for agent sessions (docs/specs/multi-host.md), read from .env:
//   ORBIT_HOSTS=alpha,beta                    ids, comma-separated ([a-z0-9_-], up to 24 characters)
//   ORBIT_REMOTE_PROJECTS=project-a,project-b projects whose sessions may leave this machine, or *
//   ORBIT_HOST_<ID>_SSH=alias                 alias from ~/.ssh/config (default: the id)
//   ORBIT_HOST_<ID>_LACKS=blender,playwright  words of a task that keep it off this host
//   ORBIT_HOST_<ID>_ROOT, _MAX_SESSIONS, _CPUS, _DISK_MAX, _MAX_LOAD, _MIN_FREE_MB, _MAX_HOURS, _MAX_HEAVY
// <ID> is the id in upper case with "-" replaced by "_".
const ID = /^[a-z0-9][a-z0-9_-]{0,23}$/;
const ALIAS = /^[A-Za-z0-9_][\w.@-]{0,99}$/; // never starts with "-": it must not become an ssh option
const ROOT = /^\/?[\w-][\w.-]*(?:\/[\w-][\w.-]*)*$/;
export const hostKey = (id, suffix) => `ORBIT_HOST_${id.toUpperCase().replace(/-/g, '_')}_${suffix}`;

const NUMBERS = { // suffix: [field, default, min, max, integer]
  MAX_SESSIONS: ['maxSessions', 2, 1, 64, true],
  CPUS: ['cpus', 2, 1, 512, true],
  DISK_MAX: ['diskMax', 85, 10, 98, true],
  MAX_LOAD: ['maxLoad', 0.7, 0.05, 8, false],
  MIN_FREE_MB: ['minFreeMb', 4096, 256, 4_194_304, true],
  MAX_HOURS: ['maxHours', 12, 1, 168, true],
  HEAVY_CPUS: ['heavyCpus', 0, 0, 512, true], // 0 = the same as CPUS
  MAX_HEAVY: ['maxHeavy', 0, 0, 64, true],     // delegated and shift heavy tasks at once; 0 = none
  RUN_AS: ['runAs', 0, 0, 999_999_999, true],  // uid for sessions when the ssh user is root; 0 = as the ssh user
};

// Returns { hosts, projects, errors }. A host with a wrong value is left out instead of running with a guess.
export function parseHosts(env = {}) {
  const list = value => String(value || '').split(',').map(s => s.trim()).filter(Boolean);
  const hosts = [], errors = [], seen = new Set();
  for (const id of list(env.ORBIT_HOSTS)) {
    if (!ID.test(id) || id === 'local') { errors.push('ORBIT_HOSTS: invalid id'); continue; }
    if (seen.has(hostKey(id, ''))) { errors.push(`ORBIT_HOSTS: duplicate id ${id}`); continue; }
    seen.add(hostKey(id, ''));
    const before = errors.length;
    const host = { id, ssh: String(env[hostKey(id, 'SSH')] || id).trim(), root: String(env[hostKey(id, 'ROOT')] || 'orbit-runner').trim() };
    if (!ALIAS.test(host.ssh)) errors.push(`${hostKey(id, 'SSH')}: invalid ssh alias`);
    if (!ROOT.test(host.root)) errors.push(`${hostKey(id, 'ROOT')}: invalid folder`);
    for (const [suffix, [field, fallback, min, max, integer]] of Object.entries(NUMBERS)) {
      const raw = String(env[hostKey(id, suffix)] ?? '').trim();
      const n = raw ? Number(raw) : fallback;
      if (!Number.isFinite(n) || n < min || n > max || (integer && !Number.isInteger(n))) errors.push(`${hostKey(id, suffix)}: ${min}-${max} expected`);
      host[field] = n;
    }
    // Accounts whose token may be sent to this host; the others stay on this machine.
    host.accounts = list(env[hostKey(id, 'ACCOUNTS')] || 'default');
    // Tools this host does not have: a task whose text names one of them is not placed there.
    host.lacks = list(env[hostKey(id, 'LACKS')]).map(word => word.toLowerCase());
    host.hide = list(env[hostKey(id, 'HIDE')] ?? '/root,/home,/data,/srv,/opt,/mnt,/media');
    if (host.hide.some(d => !/^(?:\/[\w.-]+)+$/.test(d))) errors.push(`${hostKey(id, 'HIDE')}: absolute folders expected`);
    if (host.runAs && (host.runAs < 1000 || !host.root.startsWith('/') || host.hide.some(d => `${host.root}/`.startsWith(`${d}/`)))) {
      errors.push(`${hostKey(id, 'RUN_AS')}: needs a uid from 1000 and an absolute ROOT outside HIDE`);
    }
    if (errors.length === before) hosts.push(host);
  }
  return { hosts, projects: new Set(list(env.ORBIT_REMOTE_PROJECTS)), errors };
}
