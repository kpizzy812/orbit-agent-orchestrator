import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { t } from '../i18n.mjs';

export function vastAgentEnv(source) {
  const env = { ...source };
  delete env.ANTHROPIC_API_KEY;
  delete env.CLAUDE_CODE_OAUTH_TOKEN;
  delete env.ANTHROPIC_AUTH_TOKEN;
  delete env.ANTHROPIC_BASE_URL;
  env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:4000';
  env.ANTHROPIC_AUTH_TOKEN = 'local-vast-proxy';
  env.ANTHROPIC_MODEL = 'workbench-model';
  env.ANTHROPIC_DEFAULT_OPUS_MODEL = 'workbench-model';
  env.ANTHROPIC_DEFAULT_SONNET_MODEL = 'workbench-model';
  env.ANTHROPIC_DEFAULT_HAIKU_MODEL = 'workbench-model';
  env.ANTHROPIC_SMALL_FAST_MODEL = 'workbench-model';
  env.CLAUDE_CODE_SUBAGENT_MODEL = 'workbench-model';
  env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
  env.DISABLE_AUTOUPDATER = '1';
  env.DISABLE_TELEMETRY = '1';
  env.IS_SANDBOX = '1';
  return env;
}
export const VALID_PRESETS = ['coder', 'eco', 'max'];
const execFileAsync = promisify(execFile);
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const endpoint = 'http://127.0.0.1:4000';

async function defaultConfigureBudget(usd) {
  const target = '/run/agy-bot-vast-budget.env';
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `BUDGET_USD=${usd}\n`, { mode: 0o600 });
  fs.renameSync(tmp, target);
}

async function defaultStatus() {
  const response = await fetch(`${endpoint}/__status`, { signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error(`Vast proxy status: HTTP ${response.status}`);
  return response.json();
}

async function defaultWarmup() {
  const response = await fetch(`${endpoint}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: 'workbench-model', max_tokens: 64,
      messages: [{ role: 'user', content: t('Answer in one word: ready?') }] }),
    signal: AbortSignal.timeout(180000),
  });
  if (!response.ok) throw new Error(t('Model response check: HTTP {status}', { status: response.status }));
  const result = await response.json();
  if (!result.content?.some((block) => block.type === 'text' && block.text?.trim())) {
    throw new Error(t('The model returned no text'));
  }
}

async function defaultActiveUnit() {
  for (const preset of VALID_PRESETS) {
    try {
      await execFileAsync('systemctl', ['is-active', '--quiet', `orbit-vast@${preset}.service`]);
      return preset;
    } catch {}
  }
  return null;
}

export function createVastSession({
  exec = execFileAsync,
  status = defaultStatus,
  warmup = defaultWarmup,
  configureBudget = defaultConfigureBudget,
  activeUnit = defaultActiveUnit,
  sleep = delay,
  timeoutMs = 3 * 60 * 60 * 1000,
} = {}) {
  function validate(preset) {
    if (!VALID_PRESETS.includes(preset)) throw new Error(t('Unknown Vast preset: {preset}', { preset }));
  }
  async function stop(preset) {
    validate(preset);
    await exec('systemctl', ['stop', `orbit-vast@${preset}.service`]);
  }
  async function start(preset, { signal, budgetUsd = 10 } = {}) {
    validate(preset);
    if (!Number.isFinite(budgetUsd) || budgetUsd < 1 || budgetUsd > 100) throw new Error(t('The Vast limit must be between $1 and $100'));
    const active = await activeUnit();
    if (active && active !== preset) throw new Error(t('Vast {active} is already running. Stop it first.', { active }));
    if (!active) {
      await configureBudget(budgetUsd);
      await exec('systemctl', ['start', `orbit-vast@${preset}.service`]);
    }
    const deadline = Date.now() + timeoutMs;
    try {
      while (Date.now() < deadline) {
        if (signal?.aborted) throw new Error(t('Vast start cancelled'));
        let snapshot;
        try { snapshot = await status(); } catch {
          if (await activeUnit() !== preset) throw new Error(t('The Vast service stopped before it was ready'));
          await sleep(5000); continue;
        }
        if (snapshot.failed) throw new Error(snapshot.failed);
        if (snapshot.exhausted) throw new Error(t('The Vast limit was exhausted before the model was ready'));
        if (snapshot.ready) {
          await warmup();
          return snapshot;
        }
        await sleep(5000);
      }
      throw new Error(t('The model did not come up in time'));
    } catch (error) {
      await stop(preset).catch(() => {});
      throw error;
    }
  }
  return { start, stop, status, activeUnit };
}
