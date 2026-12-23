import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { createAgentRegistry, findBinary, SEARCH_PATH } from '../src/agents/agents.mjs';
import { configErrors, loadEnv, validToken } from '../src/config.mjs';
import { validFishVoiceId } from '../src/voice/fish-tts.mjs';
import { createShortcutTts } from '../src/voice/jarvis-tts.mjs';
import { locale, t, data } from '../src/i18n.mjs';

export const root = path.dirname(import.meta.dirname);
export const login = { codex: 'codex login --device-auth', claude: 'claude auth login', agy: 'agy' };
export const providers = Object.keys(login);

// The registry hint for the built-in agy CLI is bot UI text, so it follows the requested language; the others are plain commands.
export function installHint(agent, lang = locale()) {
  return agent.id === 'agy' && !agent.proxyUrl ? t('Install the Antigravity CLI and run agy', undefined, { ORBIT_LANG: lang }) : agent.installHint;
}

export function executable(bin) {
  try {
    fs.accessSync(bin, fs.constants.X_OK);
    return fs.statSync(bin).isFile();
  } catch { return false; }
}

// Do not forward the bot config to provider processes.
export function loginEnv() {
  const childEnv = { ...process.env, PATH: SEARCH_PATH };
  for (const key of ['BOT_TOKEN','OWNER_ID','STT_API_KEY','FISH_API_KEY','OPENAI_LIVE_API_KEY']) delete childEnv[key];
  return childEnv;
}

export function probe(agent, env) {
  const id = agent.id;
  if (agent.proxyUrl || !providers.includes(id)) return null;
  const childEnv = loginEnv();
  if (id === 'claude' && env.CLAUDE_CODE_OAUTH_TOKEN) {
    childEnv.CLAUDE_CODE_OAUTH_TOKEN = env.CLAUDE_CODE_OAUTH_TOKEN;
    delete childEnv.ANTHROPIC_API_KEY;
  }
  const args = { codex: ['login','status'], claude: ['auth','status'], agy: ['models'] };
  const result = spawnSync(agent.resolvedBin, args[id], {
    cwd: os.homedir(), env: childEnv, timeout: 8000, killSignal: 'SIGKILL',
    encoding: 'utf8', stdio: ['ignore','pipe','ignore'],
  });
  if (result.status !== 0) return false;
  if (id === 'agy') return /^[a-z0-9._-]+\t+\S+/im.test(result.stdout);
  if (id === 'claude') {
    try { return JSON.parse(result.stdout).loggedIn === true; } catch { return false; }
  }
  return true;
}

export async function doctor(env, { request = fetch, auth = probe, log = console.log, lang = locale(env) } = {}) {
  const tr = (text, params) => t(text, params, { ORBIT_LANG: lang });
  const registry = createAgentRegistry(env, root);
  let ok = true;
  const check = (pass, message) => {
    if (!pass) ok = false;
    log(`${pass ? '✓' : '✗'} ${message}`);
  };
  for (const error of configErrors(env, registry, lang)) check(false, error);
  check(Number(process.versions.node.split('.')[0]) >= 22 && !!process.getBuiltinModule?.('node:sqlite'), tr('Node.js with node:sqlite (24 LTS recommended)'));
  check(!!findBinary('git'), 'Git');
  try {
    fs.accessSync(env.PROJECTS_DIR, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
    check(fs.statSync(env.PROJECTS_DIR).isDirectory(), tr('PROJECTS_DIR is a directory'));
  } catch { check(false, tr('PROJECTS_DIR is not readable/writable')); }
  const selected = registry.getExact(env.DEFAULT_AGENT || 'agy');
  for (const id of providers) {
    log(`  ${id}: ${executable(registry.getExact(id)?.resolvedBin) ? data('setup.found', 'found', { ORBIT_LANG: lang }) : tr('not found ({hint})', { hint: installHint(registry.getExact(id), lang) })}`);
  }
  if (selected) {
    if (!executable(selected.resolvedBin)) check(false, tr('Install the selected CLI or fix the binary path'));
    else {
      const status = auth(selected, env);
      if (status === null) log(tr('! Sign-in for this CLI/proxy has to be checked manually'));
      else check(status, status ? tr('CLI: sign-in confirmed') : tr('Check the sign-in: {cmd}', { cmd: login[selected.id] }));
    }
  }
  // Not an error: an unattended agent may be wanted. But a missing line must not grant it silently.
  for (const [id, key, flag] of [['claude', 'CLAUDE_EXTRA_ARGS', '--dangerously-skip-permissions'], ['gemini', 'GEMINI_EXTRA_ARGS', '--yolo']]) {
    if (!env[key]?.trim() && executable(registry.getExact(id)?.resolvedBin)) log(tr('! {key} is empty: {agent} runs every command without asking ({flag}). Set the permission flags you want in .env', { key, agent: id, flag }));
  }
  // No polling, messages, paid inference, redirects, provider output or exceptions in logs.
  const get = async (url, headers) => {
    const result = await request(url, { headers, redirect: 'error', signal: AbortSignal.timeout(8000) });
    if (!result.ok) throw Error();
    return result.json();
  };
  if (validToken(env.BOT_TOKEN)) {
    const base = `https://api.telegram.org/bot${env.BOT_TOKEN}/`;
    try {
      const me = await get(base + 'getMe');
      if (!me.ok || !me.result?.is_bot) throw Error();
      check(true, 'Telegram: getMe');
      const info = await get(base + 'getWebhookInfo');
      if (!info.ok) throw Error();
      check(info.result?.url === '', info.result?.url === '' ? tr('Telegram: polling available') : tr('A webhook is active. Disable it before starting polling'));
    } catch { check(false, tr('Telegram API: check BOT_TOKEN and the network')); }
  }
  if (env.FISH_API_KEY || env.STT_API_KEY || env.RTC_PIPER_DIR) check(!!env.TMA_URL, tr('Mini App voice: TMA_URL is required'));
  if (env.STT_API_KEY) {
    try {
      await get('https://api.groq.com/openai/v1/models', { Authorization: `Bearer ${env.STT_API_KEY}` });
      check(true, tr('Groq: model access'));
    } catch { check(false, tr('Groq: check STT_API_KEY and the network')); }
  }
  if (env.OPENAI_LIVE_API_KEY) {
    check(!!env.TMA_URL, tr('Mini App voice: TMA_URL is required'));
    check(env.VOICE_FAST_BRAIN === '1', env.VOICE_FAST_BRAIN === '1' ? tr('GPT-Live: the fast voice brain is on') : tr('GPT-Live needs VOICE_FAST_BRAIN=1'));
  }
  if (env.FISH_API_KEY && validFishVoiceId(env.FISH_VOICE_ID)) {
    try {
      const voice = await get(`https://api.fish.audio/model/${env.FISH_VOICE_ID}`, { Authorization: `Bearer ${env.FISH_API_KEY}` });
      if (voice._id !== env.FISH_VOICE_ID || voice.state !== 'trained') throw Error();
      check(true, tr('Fish: model ready (no paid synthesis)'));
    } catch { check(false, tr('Fish: check the key, model readiness and access')); }
  }
  if (env.RTC_PIPER_DIR) {
    const tts = createShortcutTts({ python:env.RTC_PYTHON, espeak:env.RTC_ESPEAK, piperDir:env.RTC_PIPER_DIR });
    try {
      if (!tts) throw Error();
      await tts.speak(data('doctor.piperText', 'Check.', { ORBIT_LANG: lang })); // The bundled Piper voices are Russian; a catalog may supply a Russian phrase.
      check(true, tr('Piper: local synthesis'));
    } catch { check(false, tr('Piper: check the models, espeak-ng and rtc/requirements.txt')); }
    finally { tts?.shutdown(); }
  }
  return ok;
}

export async function checkInstallation() {
  const file = path.join(root, '.env');
  const config = loadEnv(file);
  const tr = (text) => t(text, undefined, { ORBIT_LANG: locale({ ...config, ...process.env }) });
  if (fs.existsSync(file) && (fs.statSync(file).mode & 0o077)) {
    console.error(tr('✗ Restrict access to .env: chmod 600 .env'));
    return false;
  }
  if (Object.keys(config).some(k => k in process.env && process.env[k] !== config[k])) {
    console.log(tr('! Some .env values are overridden by this process environment'));
  }
  const env = { ...config, ...process.env };
  env.PROJECTS_DIR ||= path.join(os.homedir(), 'projects');
  return doctor(env);
}
