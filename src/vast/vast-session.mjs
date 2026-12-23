import { scrubEnv } from '../toolkit/jail.mjs';
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { t } from '../i18n.mjs';

export const DEFAULT_ENDPOINT = 'http://127.0.0.1:4000';

// systemd template of the Vast gateway: orbit-vast@ (deploy/orbit-vast@.service). Hosts installed before the rename have
// only agy-vast@ and keep it until migrated (docs/rebrand-plan.md); ORBIT_VAST_UNIT overrides the template name.
export function vastUnitBase(env = process.env, exists = fs.existsSync) {
  if (/^[a-z][\w-]{0,40}$/.test(env.ORBIT_VAST_UNIT || '')) return env.ORBIT_VAST_UNIT;
  const dirs = ['/etc/systemd/system', '/lib/systemd/system', '/usr/lib/systemd/system'];
  const installed = (base) => dirs.some((d) => exists(`${d}/${base}@.service`));
  return !installed('orbit-vast') && installed('agy-vast') ? 'agy-vast' : 'orbit-vast';
}

// Address of the local gateway in front of the GPU (VAST_ENDPOINT, default 127.0.0.1:4000). It must be a loopback
// address: the agent's prompts go there in plain HTTP, and the gateway alone talks to the rented machine over TLS.
export function vastEndpoint(raw) {
  const value = String(raw || '').trim();
  if (!value) return DEFAULT_ENDPOINT;
  let url;
  try { url = new URL(value); } catch { throw new Error(t('VAST_ENDPOINT is not a valid URL.')); }
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
      url.username || url.password || url.search || url.hash || !/^\/?$/.test(url.pathname)) {
    throw new Error(t('VAST_ENDPOINT must be a loopback address like http://127.0.0.1:4000 (the local gateway), never a remote host.'));
  }
  return `http://${url.host}`;
}

export function vastAgentEnv(source, endpoint = DEFAULT_ENDPOINT, { scrub = false } = {}) {
  // Anything that looks like a secret is dropped (the bot's own tokens, cloud keys, ...); only the toolkit allow-list stays.
  const env = scrub ? scrubEnv(source) : { ...source };
  // The rental key and weights token belong to the gateway service only, never to an agent process.
  for (const key of Object.keys(env)) if (/^VAST_|^HF_TOKEN$|^HUGGING_?FACE/i.test(key)) delete env[key];
  delete env.ANTHROPIC_API_KEY;
  delete env.CLAUDE_CODE_OAUTH_TOKEN;
  delete env.ANTHROPIC_AUTH_TOKEN;
  delete env.ANTHROPIC_BASE_URL;
  env.ANTHROPIC_BASE_URL = endpoint;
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
// Passed through --settings (higher priority than ~/.claude/settings.json), so a user-level env block can never
// redirect Vast agent requests away from the local gateway.
export function vastSettingsEnv(endpoint = DEFAULT_ENDPOINT) {
  return {
    ANTHROPIC_BASE_URL: endpoint,
    ANTHROPIC_AUTH_TOKEN: 'local-vast-proxy',
    ANTHROPIC_MODEL: 'workbench-model',
    ANTHROPIC_DEFAULT_OPUS_MODEL: 'workbench-model',
    ANTHROPIC_DEFAULT_SONNET_MODEL: 'workbench-model',
    ANTHROPIC_DEFAULT_HAIKU_MODEL: 'workbench-model',
    ANTHROPIC_SMALL_FAST_MODEL: 'workbench-model',
    CLAUDE_CODE_SUBAGENT_MODEL: 'workbench-model',
  };
}
export const VALID_PRESETS = ['coder', 'eco', 'max'];
const execFileAsync = promisify(execFile);
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function defaultConfigureBudget(usd) {
  const target = '/run/agy-bot-vast-budget.env';
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `BUDGET_USD=${usd}\n`, { mode: 0o600 });
  fs.renameSync(tmp, target);
}

async function defaultStatus(endpoint = DEFAULT_ENDPOINT) {
  const response = await fetch(`${endpoint}/__status`, { signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error(`Vast proxy status: HTTP ${response.status}`);
  return response.json();
}

async function defaultWarmup(endpoint = DEFAULT_ENDPOINT) {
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

async function defaultActiveUnit(unit = vastUnitBase()) {
  for (const preset of VALID_PRESETS) {
    try {
      await execFileAsync('systemctl', ['is-active', '--quiet', `${unit}@${preset}.service`]);
      return preset;
    } catch {}
  }
  return null;
}

export function createVastSession({
  endpoint = DEFAULT_ENDPOINT,
  exec = execFileAsync,
  status = () => defaultStatus(endpoint),
  warmup = () => defaultWarmup(endpoint),
  configureBudget = defaultConfigureBudget,
  unit = vastUnitBase(),
  activeUnit = () => defaultActiveUnit(unit),
  sleep = delay,
  timeoutMs = 3 * 60 * 60 * 1000,
} = {}) {
  function validate(preset) {
    if (!VALID_PRESETS.includes(preset)) throw new Error(t('Unknown Vast preset: {preset}', { preset }));
  }
  async function stop(preset) {
    validate(preset);
    await exec('systemctl', ['stop', `${unit}@${preset}.service`]);
  }
  async function start(preset, { signal, budgetUsd = 10 } = {}) {
    validate(preset);
    if (!Number.isFinite(budgetUsd) || budgetUsd < 1 || budgetUsd > 100) throw new Error(t('The Vast limit must be between $1 and $100'));
    const active = await activeUnit();
    if (active && active !== preset) throw new Error(t('Vast {active} is already running. Stop it first.', { active }));
    if (!active) {
      await configureBudget(budgetUsd);
      await exec('systemctl', ['start', `${unit}@${preset}.service`]);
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
