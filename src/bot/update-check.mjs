import fs from 'node:fs';

// Update notifications for self-hosted installs. Read-only: one anonymous GET to the public GitHub
// releases API; nothing about this installation is sent (no ids, no version, no hostname).

export const DEFAULT_UPDATE_REPO = 'kpizzy812/orbit-agent-orchestrator';
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export function parseVersion(text) {
  const m = SEMVER_RE.exec(String(text ?? '').trim());
  if (!m) return null;
  return { major: +m[1], minor: +m[2], patch: +m[3], pre: m[4] ? m[4].split('.') : [] };
}

function comparePre(a, b) {
  if (!a.length && !b.length) return 0;
  if (!a.length) return 1;   // a release is newer than its own prerelease
  if (!b.length) return -1;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] === undefined) return -1;
    if (b[i] === undefined) return 1;
    const an = /^\d+$/.test(a[i]), bn = /^\d+$/.test(b[i]);
    if (an && bn) { if (+a[i] !== +b[i]) return +a[i] < +b[i] ? -1 : 1; }
    else if (an !== bn) return an ? -1 : 1;
    else if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

/** -1 / 0 / 1, or null when either side is not valid semver. */
export function compareVersions(a, b) {
  const x = parseVersion(a), y = parseVersion(b);
  if (!x || !y) return null;
  for (const k of ['major', 'minor', 'patch']) if (x[k] !== y[k]) return x[k] < y[k] ? -1 : 1;
  return comparePre(x.pre, y.pre);
}

export const normalizeVersion = (v) => String(v).trim().replace(/^v/, '');

export function readLocalVersion(pkgUrl = new URL('../../package.json', import.meta.url)) {
  try { return JSON.parse(fs.readFileSync(pkgUrl, 'utf8')).version || null; } catch { return null; }
}

export function updateCheckConfig(env = process.env) {
  const off = /^(off|0|false|no|disabled?)$/i.test(String(env.ORBIT_UPDATE_CHECK ?? '').trim());
  const repo = String(env.ORBIT_UPDATE_REPO ?? '').trim();
  return { enabled: !off, repo: REPO_RE.test(repo) ? repo : DEFAULT_UPDATE_REPO };
}

/** Latest stable release of `repo`, or null on any failure (rate limit, network, no releases, bad payload). */
export async function fetchLatestRelease({ repo, fetchImpl = globalThis.fetch, timeoutMs = 10000 } = {}) {
  if (!REPO_RE.test(repo || '') || typeof fetchImpl !== 'function') return null;
  try {
    const res = await fetchImpl(`https://api.github.com/repos/${repo}/releases/latest`, {
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'orbit-update-check', 'x-github-api-version': '2022-11-28' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res?.ok) return null; // 403/429 rate limit, 404 no release, 5xx: skip quietly until the next tick
    const j = await res.json();
    if (!j || j.draft || j.prerelease || !parseVersion(j.tag_name)) return null;
    return { version: normalizeVersion(j.tag_name), notes: String(j.body || ''), url: typeof j.html_url === 'string' && j.html_url.startsWith('https://github.com/') ? j.html_url : `https://github.com/${repo}/releases/latest` };
  } catch { return null; }
}

export function trimNotes(notes, max = 900) {
  const text = String(notes || '').replace(/\r/g, '').replace(/^#{1,6}\s*/gm, '').replace(/\n{3,}/g, '\n\n').trim();
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  return cut.slice(0, Math.max(cut.lastIndexOf('\n'), max - 100)).trimEnd() + '…';
}

/**
 * `store` is a small mutable object persisted by the caller ({ notified, available, checkedAt }).
 * `notify(release)` must throw/reject when delivery failed: then the version is not marked as shown
 * and the next check retries.
 */
export function createUpdateChecker({ current, repo, enabled = true, store, save = () => {}, notify, fetchImpl, now = Date.now, intervalMs = 24 * 3600e3, setTimer = setInterval }) {
  let busy = false, timer = null;
  const pending = () => store.available && compareVersions(store.available, current) === 1 ? store.available : null;

  async function check() {
    if (!enabled || busy || !parseVersion(current)) return { status: 'disabled' };
    busy = true;
    try {
      const release = await fetchLatestRelease({ repo, fetchImpl });
      if (!release) return { status: 'skipped' };
      store.checkedAt = now();
      if (compareVersions(release.version, current) !== 1) { store.available = null; save(); return { status: 'current' }; }
      store.available = release.version; store.url = release.url;
      save();
      if (store.notified && compareVersions(release.version, store.notified) !== 1) return { status: 'already-notified', release };
      try { await notify?.(release); } catch { return { status: 'notify-failed', release }; }
      store.notified = release.version; save();
      return { status: 'notified', release };
    } finally { busy = false; }
  }

  return {
    check,
    /** Version for the Mini App banner, or null. */
    banner: () => (enabled && pending() ? { version: store.available, url: store.url || null } : null),
    start() {
      if (!enabled || timer) return;
      check().catch(() => {});
      timer = setTimer(() => check().catch(() => {}), intervalMs);
      timer.unref?.();
    },
  };
}
