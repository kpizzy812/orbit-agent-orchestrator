import { validFishVoiceId } from './voice/fish-tts.mjs';
import { configuredPostChannel } from './bot/telegram-post.mjs';
import { parseDisabled, parsePriority, parseReserve, parseSubscriptions } from './agents/claude-pool.mjs';
import { parseHosts } from './remote/hosts.mjs';
import fs from 'node:fs';
import { locale, t } from './i18n.mjs';
import path from 'node:path';

// Preserve the existing literal KEY=value format (including '=' inside values).
export function loadEnv(file) {
  const env = Object.create(null);
  if (!fs.existsSync(file)) return env;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const trimmed = line.trim();
    const i = trimmed.indexOf('=');
    if (i > 0 && !trimmed.startsWith('#')) env[trimmed.slice(0, i).trim()] = trimmed.slice(i + 1).trim();
  }
  return env;
}

export const validOwner = id => /^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id));
export const validToken = token => /^[1-9]\d{5,15}:[\w-]{30,64}$/.test(token);
export const validDirectory = dir => typeof dir === 'string' && !/[\x00-\x1f]/.test(dir) &&
  path.isAbsolute(dir) && path.parse(path.resolve(dir)).base !== '';
export function validUrl(value) {
  try {
    const url = new URL(value);
    return value.startsWith('https://') && !/\s/.test(value) && !url.username && !url.password && !url.hash && !url.search;
  } catch { return false; }
}

export function configErrors(env, registry, lang = locale(env)) {
  const tr = (text) => t(text, undefined, { ORBIT_LANG: lang });
  const errors = [];
  if (!validToken(env.BOT_TOKEN)) errors.push(tr('BOT_TOKEN: a token from @BotFather is required'));
  if (!validOwner(env.OWNER_ID)) errors.push(tr('OWNER_ID: a positive Telegram user ID is required'));
  if (!validDirectory(env.PROJECTS_DIR)) errors.push(tr('PROJECTS_DIR: set an absolute path to the projects folder, not /'));
  if (!registry.getExact(env.DEFAULT_AGENT || 'agy')) errors.push(tr('DEFAULT_AGENT: unknown agent'));
  if (env.TMA_URL && !validUrl(env.TMA_URL)) errors.push(tr('TMA_URL: HTTPS without query parameters or credentials is required'));
  if (env.TMA_PORT && (!/^\d+$/.test(env.TMA_PORT) || +env.TMA_PORT < 1 || +env.TMA_PORT > 65535)) errors.push(tr('TMA_PORT: allowed range is 1–65535'));
  if (env.TELEGRAM_POST_CHANNEL && !configuredPostChannel(env.TELEGRAM_POST_CHANNEL)) errors.push(tr('TELEGRAM_POST_CHANNEL: a single channel @username or ID is required'));
  if (env.FISH_API_KEY && !validFishVoiceId(env.FISH_VOICE_ID)) errors.push(tr('Fish: set your own FISH_VOICE_ID'));
  if (env.FISH_STREET_VOICE_ID && !validFishVoiceId(env.FISH_STREET_VOICE_ID)) errors.push('Fish: FISH_STREET_VOICE_ID');
  if (env.RTC_PIPER_DIR && ![env.RTC_PYTHON, env.RTC_ESPEAK, env.RTC_PIPER_DIR].every(validDirectory)) {
    errors.push(tr('Piper: absolute paths RTC_PYTHON, RTC_ESPEAK and RTC_PIPER_DIR are required'));
  }
  errors.push(...parseSubscriptions(env).errors, ...parsePriority(env).errors, ...parseDisabled(env).errors, ...parseReserve(env).errors, ...parseHosts(env).errors);
  return errors;
}
