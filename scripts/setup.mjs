#!/usr/bin/env node
import { validFishVoiceId } from '../src/voice/fish-tts.mjs';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createAgentRegistry } from '../src/agents/agents.mjs';
import { validOwner, validToken, validDirectory, validUrl } from '../src/config.mjs';
import { root, providers, login, loginEnv, executable, checkInstallation, installHint } from './doctor.mjs';
import { locale, t, data } from '../src/i18n.mjs';

// Do not echo secrets, retain history, or let readline replay input on a later prompt.
function terminal(tr = t) {
  let muted = true;
  const output = new Writable({ write(chunk, _, done) {
    if (!muted) process.stdout.write(chunk);
    done();
  } });
  const rl = createInterface({ input: process.stdin, output, terminal: !!process.stdin.isTTY, historySize: 0 });
  rl.on('SIGINT', () => rl.close());
  const lines = rl[Symbol.asyncIterator]();
  return {
    async ask(label, secret) {
      muted = secret;
      process.stdout.write(`${label}: `);
      const line = await lines.next();
      if (secret) process.stdout.write('\n');
      if (line.done) throw Error(tr('Input interrupted'));
      return line.value.trim();
    },
    close: () => rl.close(),
  };
}

const secretValue = value => /^[^\s\x00-\x1f]{1,4096}$/.test(value);
export async function setup({ dir = root, ask, signIn, log = console.log, registry = createAgentRegistry(process.env, dir), lang = locale() }) {
  const tr = (text, params) => t(text, params, { ORBIT_LANG: lang });
  const file = path.join(dir, '.env');
  if (fs.lstatSync(file, { throwIfNoEntry:false })) {
    log(tr('.env already exists and was not changed. Edit it by hand and run npm run doctor.'));
    return false;
  }
  const input = async (label, valid, fallback = '', secret = false) => {
    for (;;) {
      const value = (await ask(label + (fallback ? ` [${fallback}]` : ''), secret)) || fallback;
      if (!/[\x00-\x1f]/.test(value) && valid(value)) return value;
      log(tr('Invalid value. Try again.'));
    }
  };
  const choose = (label, values, fallback) => input(`${label} (${values.join('/')})`, v => values.includes(v), fallback);
  const key = label => input(label, secretValue, '', true);
  log(tr('Orbit · personal install. Run as a dedicated user without sudo. Enter keys only here, never in chat.'));
  const config = {
    BOT_TOKEN: await input(tr('1. Bot token from @BotFather'), validToken, '', true),
    OWNER_ID: await input(tr('2. Your numeric Telegram user ID (not a group ID)'), validOwner),
    PROJECTS_DIR: await input(tr('3. Absolute path to your projects'), validDirectory, path.join(os.homedir(), 'projects')),
    ORBIT_FOREIGN_WORKTREE_SWEEP: '0',
    CLAUDE_EXTRA_ARGS: '--permission-mode acceptEdits',
    GEMINI_EXTRA_ARGS: '--approval-mode default',
  };
  const found = providers.filter(id => {
    const agent = registry.getExact(id);
    const ready = executable(agent.resolvedBin);
    log(`${id}: ${ready ? data('setup.found', 'found', { ORBIT_LANG: lang }) : installHint(agent, lang)}`);
    return ready;
  });
  const agent = config.DEFAULT_AGENT = await choose(tr('4. Main CLI'), providers, found[0] || 'codex');
  log(tr("Subscriptions use this Linux user's sign-in. If you have not signed in yet: {cmd}", { cmd: login[agent] }));
  if (agent === 'claude' && await choose(tr('Claude authentication'), ['cli','token'], 'cli') === 'token') {
    config.CLAUDE_CODE_OAUTH_TOKEN = await key(tr('Value from claude setup-token'));
  }
  const useKey = agent === 'codex' && found.includes(agent) && await choose(tr('Codex authentication'), ['cli','key'], 'cli') === 'key';
  if (useKey) {
    const apiKey = await key(tr('OpenAI API key (replaces the Codex CLI sign-in)'));
    const result = spawnSync(registry.getExact(agent).resolvedBin, ['login','--with-api-key'], {
      input: apiKey + '\n', timeout: 15000, killSignal:'SIGKILL', stdio: ['pipe','ignore','ignore'],
      env: loginEnv(),
    });
    if (result.status !== 0) throw Error('Codex login failed');
  }
  const voice = await choose(tr('5. Mini App voice: off, local Piper or Fish Audio + Groq'), ['off','piper','fish'], 'off');
  if (voice !== 'off') {
    log(tr('Requires an HTTPS proxy to 127.0.0.1:8787. Groq receives audio, Fish receives text.'));
    config.TMA_URL = await input(tr('Public HTTPS URL of the Mini App'), validUrl);
    if (voice === 'piper') {
      config.RTC_PYTHON = await input(tr('Python with rtc/requirements.txt'), validDirectory, path.join(dir,'.venv-rtc/bin/python'));
      config.RTC_ESPEAK = await input('espeak-ng', validDirectory, '/usr/bin/espeak-ng');
      config.RTC_PIPER_DIR = await input(tr('Piper models directory (Dmitri and Irina)'), validDirectory, path.join(os.homedir(), 'piper'));
      if (await choose(tr('Enable Groq speech recognition'), ['no','yes'], 'no') === 'yes') config.STT_API_KEY = await key('Groq API key');
    } else {
      config.FISH_API_KEY = await key('Fish Audio API key');
      config.FISH_VOICE_ID = await input(tr('Your Fish voice ID (32 hex)'), validFishVoiceId);
      config.STT_API_KEY = await key('Groq API key');
    }
  }
  const interactive = signIn && found.includes(agent) && !useKey && !config.CLAUDE_CODE_OAUTH_TOKEN &&
    await choose(tr('Sign in now: {cmd}', { cmd: login[agent] }) + (agent === 'agy' ? tr(' (exit the CLI after signing in)') : ''), ['no','yes'], 'no') === 'yes';
  if (lang === 'ru') config.ORBIT_LANG = 'ru';
  fs.mkdirSync(config.PROJECTS_DIR, { recursive:true, mode:0o700 });
  const text = Object.entries(config).map(([k,v]) => `${k}=${v}\n`).join('');
  fs.writeFileSync(file, text, { flag:'wx', mode:0o600 });
  log(tr('Created .env (0600).'));
  if (interactive) signIn(registry.getExact(agent));
  log(tr('Checking settings…'));
  return true;
}

async function main() {
  if (process.argv[2] !== 'doctor') {
    const rl = terminal();
    try {
      const signIn = process.stdin.isTTY && (agent => {
        rl.close();
        spawnSync(agent.resolvedBin, login[agent.id].split(' ').slice(1), {
          cwd: os.homedir(), env: loginEnv(), stdio:'inherit',
        });
      });
      if (!await setup({ ask:rl.ask, signIn })) return;
    } finally { rl.close(); }
  }
  const ok = await checkInstallation();
  console.log(ok ? t("Done: npm start → the bot's private chat → /setup") : t('Fix the errors and run npm run doctor again.'));
  if (!ok) process.exitCode = 1;
}
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(() => {
    console.error(t('Setup did not finish. Check your input, directory permissions, .env and the CLI sign-in.'));
    process.exitCode = 1;
  });
}
