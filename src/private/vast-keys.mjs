// Protected storage for Vast.ai and Hugging Face credentials (/etc/agy-bot/vast.env by default).
// The bot only writes and checks presence (boolean status without values); the systemd unit
// orbit-vast@.service loads the file directly as EnvironmentFile. Agent processes never see it.
import path from 'node:path';
import { t } from '../i18n.mjs';
import { createEnvFile } from './env-file.mjs';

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

export function createVastKeyStore({ filePath = DEFAULT_VAST_ENV_FILE } = {}) {
  const target = resolveVastEnvPath(filePath);

  const file = createEnvFile(target);

  function status() {
    try {
      const values = file.read();
      // Only booleans leave this function; never return values, prefixes, lengths or hashes.
      return { readable: true, exists: Boolean(values), vast: Boolean(values?.VAST_API_KEY), hf: Boolean(values?.HF_TOKEN) };
    } catch (err) {
      return { readable: false, exists: file.exists(), vast: false, hf: false, errorCode: err?.code || 'EIO' };
    }
  }

  function updateFile(key, nextValue) {
    file.update(key, nextValue);
    return status();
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
