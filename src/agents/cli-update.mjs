// Keeps the Claude Code CLI from silently falling behind: an old CLI does not know new models and
// resolves "opus"/"sonnet" to the previous ones. Once a day the latest published version is read; at
// service start a native install is updated, and put back on the previous version if the new one does
// not start. Only anonymous GETs of the public version file and changelog; nothing is sent.
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { compareVersions } from '../bot/update-check.mjs';

const execFileAsync = promisify(execFile);
export const LATEST_URL = 'https://downloads.claude.ai/claude-code-releases/latest';
export const CHANGELOG_URL = 'https://raw.githubusercontent.com/anthropics/claude-code/main/CHANGELOG.md';
const WEEK_MS = 7 * 24 * 3600e3;
const VERSION_RE = /^\d+\.\d+\.\d+$/;

/** 'native' (symlink into .../claude/versions/, can be updated here), 'npm' (notify only) or null. */
export function installKind(bin) {
  try {
    const real = fs.realpathSync(bin);
    if (path.dirname(real).endsWith(path.join('claude', 'versions'))) return fs.lstatSync(bin).isSymbolicLink() ? 'native' : null;
    return real.includes(path.join('@anthropic-ai', 'claude-code')) ? 'npm' : null;
  } catch { return null; }
}

/** Model ids announced by changelog entries newer than `installed`, up to `latest`. */
export function newModels(changelog, installed, latest) {
  const found = new Set();
  let inside = false;
  for (const line of String(changelog || '').split('\n')) {
    const head = /^## (\d+\.\d+\.\d+)/.exec(line);
    if (head) { inside = compareVersions(head[1], installed) === 1 && compareVersions(head[1], latest) !== 1; continue; }
    const m = inside && /^- (?:Added|Introducing) Claude (Opus|Sonnet|Haiku|Fable) (\d+(?:\.\d+)?)\b/.exec(line);
    if (m) found.add(`Claude ${m[1]} ${m[2]}`);
  }
  return [...found];
}

async function fetchText(url, fetchImpl) {
  try {
    const res = await fetchImpl(url, { headers: { 'user-agent': 'orbit-update-check' }, signal: AbortSignal.timeout(20000) });
    return res?.ok ? await res.text() : null;
  } catch { return null; }
}

/**
 * `store` is persisted by the caller. `notify({ installed, latest, models, stale, kind, failed })`
 * must reject when delivery failed, so the next check retries.
 */
export function createCliUpdater({ bin, env = process.env, store, save = () => {}, notify, enabled = true, install = true,
  fetchImpl = globalThis.fetch, run = execFileAsync, now = Date.now, intervalMs = 24 * 3600e3, setTimer = setInterval, log = console.error }) {
  let busy = false, timer = null;
  const kind = enabled && bin ? installKind(bin) : null;
  const exec = (args, timeout) => run(bin, args, { env, timeout, maxBuffer: 1024 * 1024 });

  async function installedVersion() {
    try { return /^(\d+\.\d+\.\d+) \(Claude Code\)/.exec(String((await exec(['--version'], 30000)).stdout).trim())?.[1] || null; }
    catch { return null; }
  }
  async function latestVersion() {
    const text = (await fetchText(LATEST_URL, fetchImpl))?.trim();
    return VERSION_RE.test(text || '') ? text : null;
  }
  async function starts(version) {
    if (await installedVersion() !== version) return false;
    try { await exec(['--help'], 30000); return true; } catch { return false; }
  }

  // The installer may prune old versions, so a hard link (no extra disk) keeps the previous binary.
  const backupPath = (target, version) => path.join(path.dirname(path.dirname(target)), `orbit-previous-${version}`);
  function keepPrevious(target, version) {
    const backup = backupPath(target, version);
    const dir = path.dirname(backup);
    for (const name of fs.readdirSync(dir)) if (name.startsWith('orbit-previous-')) fs.rmSync(path.join(dir, name), { force: true });
    fs.linkSync(target, backup);
  }
  function rollback({ from, target }) {
    if (!fs.existsSync(target)) fs.linkSync(backupPath(target, from), target);
    const tmp = `${bin}.orbit-rollback`;
    fs.rmSync(tmp, { force: true });
    fs.symlinkSync(target, tmp);
    fs.renameSync(tmp, bin);
  }
  function settle(ok) {
    const { to } = store.pending;
    if (!ok) {
      rollback(store.pending);
      store.failed = to;
      store.lagNotified = false;
      log(`Claude Code ${to} did not start; rolled back to ${store.pending.from}`);
    } else log(`Claude Code updated: ${store.pending.from} -> ${to}`);
    store.pending = null;
    save();
    return { status: ok ? 'updated' : 'rolled-back', version: to };
  }

  /** At service start: finish an interrupted update, then install a newer version (once per version). */
  async function apply() {
    if (kind !== 'native' || !install || busy) return { status: 'disabled' };
    busy = true;
    try {
      if (store.pending) {
        const current = await installedVersion();
        if (current !== store.pending.from) return settle(await starts(store.pending.to));
        store.pending = null; save();
      }
      const from = await installedVersion();
      const to = from && await latestVersion();
      if (!to) return { status: 'skipped' };
      if (compareVersions(to, from) !== 1) return { status: 'current' };
      if (store.failed === to) return { status: 'known-bad', version: to };
      const target = fs.realpathSync(bin);
      keepPrevious(target, from);
      store.pending = { from, to, target };
      save();
      try { await exec(['install', to], 10 * 60e3); }
      catch (err) {
        log(`Claude Code ${to} install failed: ${err.message}`);
        // Nothing was switched (network, disk): not a bad version, the next start tries again.
        if (await installedVersion() === from) {
          store.pending = null; save();
          return { status: 'install-failed', version: to };
        }
      }
      return settle(await starts(to));
    } finally { busy = false; }
  }

  /** Daily: one message for newly released models, or one when the CLI stays behind for over a week. */
  async function check() {
    if (!kind || busy) return { status: 'disabled' };
    busy = true;
    try {
      const installed = await installedVersion();
      const latest = installed && await latestVersion();
      if (!latest) return { status: 'skipped' };
      if (compareVersions(latest, installed) !== 1) {
        Object.assign(store, { behindSince: null, lagNotified: false });
        save();
        return { status: 'current' };
      }
      store.behindSince ||= now();
      save();
      const announced = store.models || [];
      const models = newModels(await fetchText(CHANGELOG_URL, fetchImpl), installed, latest).filter(m => !announced.includes(m));
      const stale = !store.lagNotified && now() - store.behindSince > WEEK_MS;
      if (!models.length && !stale) return { status: 'quiet' };
      try { await notify?.({ installed, latest, models, stale, kind: install ? kind : 'manual', failed: store.failed === latest }); }
      catch { return { status: 'notify-failed' }; }
      store.models = [...announced, ...models].slice(-20);
      store.lagNotified = true;
      save();
      return { status: 'notified', models };
    } finally { busy = false; }
  }

  return {
    apply,
    check,
    start() {
      if (!kind || timer) return;
      const tick = () => check().catch(err => log(`Claude Code version check: ${err.message}`));
      apply().catch(err => log(`Claude Code update: ${err.message}`)).then(tick);
      timer = setTimer(tick, intervalMs);
      timer.unref?.();
    },
  };
}
