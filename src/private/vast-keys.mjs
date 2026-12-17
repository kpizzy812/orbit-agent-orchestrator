// Protected storage for Vast.ai and Hugging Face credentials (/etc/agy-bot/vast.env by default).
// The bot only writes and checks presence (boolean status without values); the systemd unit
// orbit-vast@.service loads the file directly as EnvironmentFile. Agent processes never see it.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { t } from '../i18n.mjs';

export const DEFAULT_VAST_ENV_FILE = '/etc/agy-bot/vast.env';
export const VAST_KEY_NAMES = Object.freeze(['VAST_API_KEY', 'HF_TOKEN']);
export const KEY_BY_SHORT = Object.freeze({ vast: 'VAST_API_KEY', hf: 'HF_TOKEN' });
export const SHORT_BY_KEY = Object.freeze({ VAST_API_KEY: 'vast', HF_TOKEN: 'hf' });

// Single-line ASCII token: matches Vast API keys, Hugging Face tokens (hf_...) and dummy test keys,
// while rejecting spaces, newlines, quotes, backslashes, slashes (commands) and shell metacharacters.
const VALID_VALUE = /^[A-Za-z0-9._-]{8,512}$/;

export function resolveVastEnvPath(raw) {
  const value = String(raw || '').trim();
  if (!value) return DEFAULT_VAST_ENV_FILE;
  if (/[\x00-\x1f\x7f]/.test(value) || !path.isAbsolute(value) || path.parse(path.resolve(value)).base === '') {
    throw Object.assign(new Error(t('VAST_ENV_FILE must be an absolute file path.')), { code: 'EINVAL' });
  }
  return path.resolve(value);
}

export function normalizeKeyName(name) {
  if (VAST_KEY_NAMES.includes(name)) return name;
  if (typeof name === 'string' && Object.hasOwn(KEY_BY_SHORT, name.toLowerCase())) return KEY_BY_SHORT[name.toLowerCase()];
  return null;
}

export function keyLabel(name) {
  return name === 'VAST_API_KEY' ? t('Vast API key') : t('Hugging Face token');
}

export function validateKeyValue(name, raw) {
  const key = normalizeKeyName(name);
  if (!key) return { ok: false, reason: 'unknown_key' };
  if (typeof raw !== 'string' || !VALID_VALUE.test(raw)) return { ok: false, reason: 'invalid_format' };
  return { ok: true, key };
}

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

function readValues(filePath) {
  const values = Object.create(null);
  const raw = fs.readFileSync(filePath, 'utf8');
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const k = trimmed.slice(0, eq).trim();
    const v = trimmed.slice(eq + 1).trim();
    values[k] = v;
  }
  return values;
}

function sanitizeError(err) {
  const code = err?.code || 'EIO';
  const out = new Error(`storage error (${code})`);
  out.code = code;
  return out;
}

export function createVastKeyStore({ filePath = DEFAULT_VAST_ENV_FILE } = {}) {
  const target = resolveVastEnvPath(filePath);

  function status() {
    try {
      assertSafeTarget(target);
      if (!fs.existsSync(target)) {
        return { readable: true, exists: false, vast: false, hf: false };
      }
      const values = readValues(target);
      const vast = Boolean(values.VAST_API_KEY);
      const hf = Boolean(values.HF_TOKEN);
      // Drop references immediately; never return values, prefixes, lengths or hashes.
      values.VAST_API_KEY = '';
      values.HF_TOKEN = '';
      return { readable: true, exists: true, vast, hf };
    } catch (err) {
      return { readable: false, exists: fs.existsSync(target), vast: false, hf: false, errorCode: err?.code || 'EIO' };
    }
  }

  function updateFile(key, nextValue) {
    try {
      assertSafeTarget(target);
      const dir = path.dirname(target);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const existing = fs.existsSync(target) ? parseLines(fs.readFileSync(target, 'utf8')) : [];
      const keyPattern = new RegExp(`^\\s*${key}\\s*=`);
      const kept = [];
      let replaced = false;
      for (const line of existing) {
        if (keyPattern.test(line)) {
          if (nextValue !== null && !replaced) {
            kept.push(`${key}=${nextValue}`);
            replaced = true;
          }
          continue;
        }
        kept.push(line);
      }
      if (nextValue !== null && !replaced) kept.push(`${key}=${nextValue}`);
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
      return status();
    } catch (err) {
      throw sanitizeError(err);
    }
  }

  function set(name, value) {
    const check = validateKeyValue(name, value);
    if (!check.ok) {
      throw Object.assign(new Error(check.reason), { code: 'EINVAL', reason: check.reason });
    }
    return updateFile(check.key, value);
  }

  function clear(name) {
    const key = normalizeKeyName(name);
    if (!key) throw Object.assign(new Error('unknown_key'), { code: 'EINVAL', reason: 'unknown_key' });
    return updateFile(key, null);
  }

  return { filePath: target, status, set, clear, validate: validateKeyValue };
}
