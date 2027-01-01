import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, execFile } from 'node:child_process';
import { t } from '../i18n.mjs';
import { claudeModelList } from './claude-models.mjs';
import { fileURLToPath } from 'node:url';
import { toolkitMcpServers } from '../toolkit/config.mjs';
import { withVastPrompt } from '../vast/vast-prompt.mjs';
import { TOOLKIT_SERVERS, bridgeServerName } from '../brand.mjs';

export const CODEX_CODE_MODEL = 'gpt-6.2-sol';
export const CODEX_VISUAL_MODEL = 'gpt-6.3-astra';
export const CODEX_CODE_EFFORT = 'high';
// Projects where Codex never gets the visual model by itself: ORBIT_CODEX_CODE_MODEL_ONLY=project-a,project-b.
// A model the owner or the orchestrator names is kept.
export const codexCodeModelOnly = (project, env = process.env) => String(env.ORBIT_CODEX_CODE_MODEL_ONLY || '').split(',').map(s => s.trim()).filter(Boolean).includes(project);

// A fresh unconfigured run gets the Orbit defaults. A resume keeps the CLI session's
// model/effort; null is an explicit request to leave that option to the CLI.
export function codexLaunchDefaults({ convId, model, effort }) {
  const selectedModel = model === undefined && !convId ? CODEX_CODE_MODEL : model;
  return {
    model: selectedModel,
    effort: effort === undefined && !convId && selectedModel === CODEX_CODE_MODEL ? CODEX_CODE_EFFORT : effort,
  };
}

// Claude Code asks for permission to read outside the working folder, and a headless run cannot answer. These session
// rules (passed with --settings, the user's own config is not touched) open one folder for reading only. A leading
// "//" means an absolute path; a symlinked folder needs both spellings.
export function readAllowRules(dir) {
  const spellings = new Set([path.resolve(dir)]);
  try { spellings.add(fs.realpathSync(dir)); } catch { /* not created yet */ }
  return [...spellings].map((p) => `Read(/${p.replace(/[*?[\]]/g, '\\$&')}/**)`);
}

const commonEfforts = ['low', 'medium', 'high', 'xhigh'];
const delegateLevels = {
  agy: ['none', ...commonEfforts, 'max'],
  claude: [...commonEfforts, 'max'],
  codex: commonEfforts,
};
// A prompt starting with '-' must reach the agent as text, never as a CLI option (e.g. a relayed
// `-c sandbox_mode=...`). A leading space is invisible to the model and stops option parsing.
export const promptArg = (p) => (typeof p === 'string' && p.startsWith('-') ? ` ${p}` : p);

export const delegateEfforts = [...new Set(Object.values(delegateLevels).flat())];

export function validateDelegateEffort(agentId, effort) {
  if (effort === undefined) return;
  const levels = Object.hasOwn(delegateLevels, agentId) && delegateLevels[agentId];
  if (!levels || !levels.includes(effort)) {
    throw new Error(levels ? t('Invalid effort for {agent}: choose {levels}.', { agent: agentId, levels: levels.join(', ') }) : t('The agent does not support effort when delegating.'));
  }
}

// Model ids are passed to a CLI as an argument value: allow only plain ids, never flags or whitespace.
export function validateDelegateModel(model) {
  if (model === undefined) return;
  if (typeof model !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:/@\[\]-]{0,79}$/.test(model)) {
    throw new Error(t('Invalid model: up to 80 characters, letters, digits and . _ : / @ [ ] -, no spaces and no leading hyphen.'));
  }
}

const SEARCH_PATH = [
  path.join(process.env.HOME || os.homedir(), '.local', 'bin'),
  '/usr/local/sbin',
  '/usr/local/bin',
  '/usr/sbin',
  '/usr/bin',
  '/sbin',
  '/bin',
  process.env.PATH || '',
].filter(Boolean).join(':');

// registry.list()/get() resolve binaries on every call (menus, status, job start). Missing binaries
// fall back to a synchronous `which` fork, so results are cached briefly.
const BINARY_TTL_MS = 30_000;
const binaryCache = new Map();
export function clearBinaryCache() { binaryCache.clear(); }
export function findBinary(cmd, envOverride) {
  const key = `${cmd}\0${envOverride || ''}`;
  const hit = binaryCache.get(key);
  if (hit && Date.now() - hit.at < BINARY_TTL_MS) return hit.value;
  const value = findBinaryUncached(cmd, envOverride);
  binaryCache.set(key, { value, at: Date.now() });
  return value;
}

function findBinaryUncached(cmd, envOverride) {
  if (envOverride && fs.existsSync(envOverride)) return envOverride;
  if (cmd.includes('/')) return fs.existsSync(cmd) ? cmd : null;
  for (const dir of SEARCH_PATH.split(':')) {
    if (!dir) continue;
    const full = path.join(dir, cmd);
    try {
      fs.accessSync(full, fs.constants.X_OK);
      return full;
    } catch {}
  }
  try {
    const out = execFileSync('which', [cmd], {
      encoding: 'utf8',
      env: { ...process.env, PATH: SEARCH_PATH },
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

const claudeStatusCache = new Map();
export function isClaudeConfigured(env = process.env) {
  const key = `${env.CLAUDE_BIN || ''}\0${env.HOME || ''}\0${Boolean(env.CLAUDE_CODE_OAUTH_TOKEN || env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN)}`;
  const hit = claudeStatusCache.get(key);
  if (hit && Date.now() - hit.at < BINARY_TTL_MS) return hit.value;
  const value = isClaudeConfiguredUncached(env);
  claudeStatusCache.set(key, { value, at: Date.now() });
  return value;
}

function isClaudeConfiguredUncached(env = process.env) {
  const bin = findBinary(env.CLAUDE_BIN || 'claude');
  if (!bin) return false;
  if (env.CLAUDE_CODE_OAUTH_TOKEN || env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN) return true;
  try {
    const status = JSON.parse(execFileSync(bin, ['auth', 'status'], {
      encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...env, HOME: env.HOME || os.homedir(), PATH: SEARCH_PATH },
    }));
    return status.loggedIn === true;
  } catch {
    return false;
  }
}

// result.modelUsage: { "<model id>": { inputTokens, outputTokens, cacheReadInputTokens, cacheCreationInputTokens, costUSD } }
function modelBreakdown(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const n = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0);
  const out = {};
  for (const [id, m] of Object.entries(raw).slice(0, 12)) {
    if (!m || typeof m !== 'object') continue;
    out[String(id).slice(0, 80)] = { input: n(m.inputTokens), output: n(m.outputTokens), cacheRead: n(m.cacheReadInputTokens),
      cacheCreation: n(m.cacheCreationInputTokens), costUsd: n(m.costUSD) };
  }
  return out;
}

function splitExtraArgs(raw) {
  if (!raw || !raw.trim()) return [];
  return raw.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g)?.map((s) => s.replace(/^["']|["']$/g, '')) || [];
}

function formatToolAction(name, params) {
  if (!name) return t('🔧 working...');
  const p = params || {};
  const cmd = p.CommandLine || p.command || p.cmd;
  if (cmd) return `💻 ${String(cmd).replace(/\s+/g, ' ').slice(0, 65)}`;
  const file = p.AbsolutePath || p.Path || p.TargetFile || p.file_path || p.path;
  if (file) {
    const icon = /write|edit|replace|patch/i.test(name) ? '✏️' : '📖';
    return `${icon} ${path.basename(String(file))}`;
  }
  const q = p.query || p.Query || p.pattern;
  if (q) return `🔎 ${String(q).slice(0, 55)}`;
  return `🔧 ${name}`;
}

let agyModelsCache = { bin: '', fetchedAt: 0, models: [] };
let codexModelsCache = { bin: '', fetchedAt: 0, models: [] };

const MODELS_TTL_MS = 10 * 60 * 1000;
const modelRefreshes = new Map();

function runAsync(bin, args, timeout) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, {
      encoding: 'utf8', env: { ...process.env, HOME: process.env.HOME || os.homedir(), PATH: SEARCH_PATH },
      timeout, maxBuffer: 16 * 1024 * 1024,
    }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });
}

// Never blocks the event loop: returns the cached list at once and refreshes it in the background
// when missing/stale (menus show the default entry until the first refresh lands).
function cachedModels(cache, resolvedBin, refresh) {
  if (!resolvedBin) return [];
  const fresh = cache.bin === resolvedBin && cache.models.length && Date.now() - cache.fetchedAt < MODELS_TTL_MS;
  if (!fresh && !modelRefreshes.has(resolvedBin + refresh.name)) {
    const task = refresh(resolvedBin).catch(() => {}).finally(() => modelRefreshes.delete(resolvedBin + refresh.name));
    modelRefreshes.set(resolvedBin + refresh.name, task);
  }
  return cache.bin === resolvedBin ? cache.models : [];
}

async function refreshCodexModels(resolvedBin) {
  const data = JSON.parse(await runAsync(resolvedBin, ['debug', 'models'], 8000));
  const models = (Array.isArray(data) ? data : data.models || [])
    .filter((m) => m && m.visibility === 'list' && typeof m.slug === 'string')
    .map((m) => ({ id: m.slug, label: typeof m.display_name === 'string' ? m.display_name : m.slug }));
  if (models.length) codexModelsCache = { bin: resolvedBin, fetchedAt: Date.now(), models };
}

async function refreshAgyModels(resolvedBin) {
  const out = await runAsync(resolvedBin, ['models'], 8000);
  const parsed = [];
  for (const line of out.split('\n')) {
    const m = line.match(/^([a-z0-9._-]+)\t+(.+)$/i);
    if (m) parsed.push({ id: m[1].trim(), label: m[2].trim() });
  }
  if (parsed.length > 0) agyModelsCache = { bin: resolvedBin, fetchedAt: Date.now(), models: parsed };
}

function fetchCodexModels(resolvedBin) { return cachedModels(codexModelsCache, resolvedBin, refreshCodexModels); }
function fetchAgyModels(resolvedBin) { return cachedModels(agyModelsCache, resolvedBin, refreshAgyModels); }

export async function prewarmModels(registry) {
  for (const id of ['agy', 'codex']) {
    const a = registry.getExact(id);
    if (a?.resolvedBin) a.listModels(a.resolvedBin);
  }
  await Promise.all(modelRefreshes.values());
}

// The host's user-level Claude config can declare the same agent bridge under another name (the bot's own copy is "orbit",
// see bridgeServerName; older hosts may still register it as "agy-bot" or under a custom name such as "legacy-bridge").
// Two copies give the model two identical tool sets and it mixes them up, so every other copy is switched off for Vast.
export function duplicateBridgeServers(env = process.env) {
  const files = [env.CLAUDE_CONFIG_DIR && path.join(env.CLAUDE_CONFIG_DIR, '.claude.json'), path.join(env.HOME || os.homedir(), '.claude.json')].filter(Boolean);
  const names = new Set();
  const own = bridgeServerName(env);
  for (const file of files) {
    try {
      const servers = JSON.parse(fs.readFileSync(file, 'utf8'))?.mcpServers || {};
      for (const [name, def] of Object.entries(servers)) {
        if (name !== own && /^[\w-]+$/.test(name) && (def?.args || []).some((a) => /agent-bridge\.mjs$/.test(String(a)))) names.add(name);
      }
    } catch { /* no user config */ }
  }
  return [...names];
}

export function createAgentRegistry(env = {}, botDir = import.meta.dirname) {
  const builtin = [
    {
      id: 'agy',
      streamsDeltas: true,
      name: 'Antigravity',
      shortName: 'Antigravity',
      bin: env.AGY_BIN || 'agy',
      installHint: t('Install the Antigravity CLI and run agy'),
      tmuxCmd: 'agy -c || agy',
      supportsAudio: true,
      supportsImage: true,
      supportsEffort: true,
      listModels(resolvedBin) {
        return fetchAgyModels(resolvedBin);
      },
      buildArgs({ prompt, convId, model, effort, warmVoice = false }) {
        const args = ['-p', warmVoice ? '' : promptArg(prompt), '--output-format', 'stream-json'];
        if (warmVoice) args.push('--input-format', 'stream-json');
        if (convId) args.push('--conversation', convId);
        if (model) args.push('--model', model);
        if (effort) args.push('--effort', effort);
        args.push(...splitExtraArgs(env.AGY_EXTRA_ARGS));
        return args;
      },
      parseLine(line, acc) {
        if (!line.startsWith('{')) return;
        const evt = JSON.parse(line);
        if (evt.conversation_id) acc.convId = evt.conversation_id;
        if (evt.event === 'init' && evt.conversation_id) {
          acc.onInit?.(evt.conversation_id);
        } else if (evt.event === 'step_update' && evt.step_update) {
          const su = evt.step_update;
          if (su.step_type === 'tool' && su.state === 'ACTIVE') {
            acc.action = formatToolAction(su.tool_name, su.tool_info?.parameters);
          } else if (su.step_type === 'agent_response' && typeof su.text_delta === 'string') {
            acc.streamed += su.text_delta;
            acc.action = t('✍️ Writing the reply...');
          }
        } else if (evt.event === 'result' && evt.result) {
          const r = evt.result;
          if (r.conversation_id) acc.convId = r.conversation_id;
          if (typeof r.response === 'string') acc.finalText = r.response;
          if (typeof r.duration_seconds === 'number') acc.durationSec = r.duration_seconds;
          acc.status = r.status || 'SUCCESS';
          if (r.usage) {
            acc.usage = {
              input: Number(r.usage.input_tokens || 0),
              output: Number(r.usage.output_tokens || 0),
              thinking: Number(r.usage.thinking_tokens || 0),
              cacheRead: Number(r.usage.cache_read_tokens || 0),
              total: Number(r.usage.total_tokens || 0),
              costUsd: 0,
            };
          }
        }
      },
    },
    {
      id: 'claude',
      name: 'Claude Code',
      shortName: 'claude',
      claudeFramework: true,
      supportsLiveStdin: true,
      bin: env.CLAUDE_BIN || 'claude',
      installHint: 'npm install -g @anthropic-ai/claude-code && claude',
      tmuxCmd: 'claude -c || claude',
      supportsAudio: false,
      supportsImage: true,
      supportsEffort: true,
      effortLevels: delegateLevels.claude,
      // Claude Code refuses --dangerously-skip-permissions as root unless told it runs in a sandbox.
      // Disable the 10-minute print-mode background wait ceiling so async subagents are not killed mid-run.
      env: { IS_SANDBOX: '1', CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: '0' },
      listModels() {
        return claudeModelList();
      },
      buildArgs({ prompt, convId, model, effort, bridgePath, disallowedTools, settings, liveStdin, appendSystemPrompt, extraMcpServers, forkSession }) {
        const args = liveStdin
          ? ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--replay-user-messages', '--verbose', '--forward-subagent-text']
          : ['-p', promptArg(prompt), '--output-format', 'stream-json', '--verbose', '--forward-subagent-text'];
        const mcpServers = { ...(bridgePath ? { [bridgeServerName(env)]: { command: process.execPath, args: [bridgePath] } } : {}), ...(extraMcpServers || {}) };
        if (Object.keys(mcpServers).length) args.push('--mcp-config', JSON.stringify({ mcpServers }));
        if (convId) args.push('--resume', convId);
        // A background leader turn reads the session but writes a new one (the leader history does not grow).
        if (convId && forkSession) args.push('--fork-session');
        if (model) args.push('--model', model);
        if (effort) args.push('--effort', effort);
        if (settings) args.push('--settings', typeof settings === 'string' ? settings : JSON.stringify(settings));
        if (Array.isArray(disallowedTools) && disallowedTools.length) args.push('--disallowedTools', disallowedTools.join(','));
        if (appendSystemPrompt) args.push('--append-system-prompt', appendSystemPrompt);
        const extra = splitExtraArgs(env.CLAUDE_EXTRA_ARGS);
        if (extra.length) args.push(...extra);
        else args.push('--dangerously-skip-permissions');
        return args;
      },
      parseLine(line, acc) {
        if (!line.startsWith('{')) return;
        const evt = JSON.parse(line);
        if (evt.session_id && !evt.parent_tool_use_id) {
          const first = !acc.convId;
          acc.convId = evt.session_id;
          if (first) acc.onInit?.(evt.session_id);
        }
        if (evt.type === 'system' && evt.subtype === 'init' && typeof evt.model === 'string') acc.model = evt.model.slice(0, 80);
        if (evt.type === 'stream_event' && !evt.parent_tool_use_id && evt.event?.type === 'content_block_delta' && evt.event.delta?.type === 'text_delta' && typeof evt.event.delta.text === 'string') {
          acc.onTextDelta?.(evt.event.delta.text, acc.streamed);
        }
        if (evt.type === 'assistant' && Array.isArray(evt.message?.content)) {
          for (const block of evt.message.content) {
            if (evt.parent_tool_use_id) {
              const subagent = acc.subagents?.get(evt.parent_tool_use_id);
              if (subagent && block.type === 'tool_use') subagent.action = formatToolAction(block.name, block.input);
              else if (subagent && block.type === 'text') subagent.action = t('Writing the reply');
              continue;
            }
            if (block.type === 'tool_use') {
              if (block.name === 'Agent') {
                acc.subagents?.set(block.id, {
                  name: String(block.input?.name || block.input?.description || t('Helper')).slice(0, 60),
                  model: String(block.input?.model || t('default')).slice(0, 40),
                  effort: String(block.input?.effort || t('default')).slice(0, 20),
                  action: t('Working'),
                });
              }
              acc.action = formatToolAction(block.name, block.input);
            } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
              acc.onThinking?.(block.thinking);
            } else if (block.type === 'text' && typeof block.text === 'string') {
              acc.streamed += (acc.streamed ? '\n' : '') + block.text;
              acc.action = t('✍️ Writing the reply...');
            }
          }
        } else if (evt.type === 'system' && evt.subtype === 'background_tasks_changed') {
          const tasks = Array.isArray(evt.tasks) ? evt.tasks : [];
          acc.backgroundTasks = tasks.length;
          acc.onBackgroundTasksChanged?.(tasks.length, tasks);
        } else if (evt.type === 'system' && evt.subtype === 'task_started') {
          acc.onTaskStarted?.(evt);
        } else if (evt.type === 'system' && evt.subtype === 'task_notification') {
          if (evt.tool_use_id) acc.subagents?.delete(evt.tool_use_id);
          acc.onTaskNotification?.(evt);
        } else if (evt.type === 'user' && !evt.parent_tool_use_id) {
          if (evt.isReplay && evt.uuid) acc.onUserReplay?.(evt.uuid);
          if (Array.isArray(evt.message?.content)) {
            for (const block of evt.message.content) {
              if (block.type === 'tool_result' && !JSON.stringify(block.content).includes('Async agent launched')) acc.subagents?.delete(block.tool_use_id);
            }
          }
        } else if (evt.type === 'rate_limit_event') {
          // Subscription windows (5 hours, week): utilization and reset time, reported by the CLI itself.
          if (!evt.parent_tool_use_id && evt.rate_limit_info && typeof evt.rate_limit_info === 'object') { acc.rateLimit = evt.rate_limit_info; acc.rateLimitAt = Date.now(); }
        } else if (evt.type === 'result') {
          if (evt.parent_tool_use_id) { acc.subagents?.delete(evt.parent_tool_use_id); return; }
          if (typeof evt.result === 'string') acc.finalText = evt.result;
          if (typeof evt.duration_ms === 'number') acc.durationSec = evt.duration_ms / 1000;
          acc.status = evt.is_error ? 'ERROR' : 'SUCCESS';
          if (evt.usage) {
            const input = Number(evt.usage.input_tokens || 0);
            const output = Number(evt.usage.output_tokens || 0);
            const cacheRead = Number(evt.usage.cache_read_input_tokens || 0);
            acc.usage = {
              input,
              output,
              thinking: 0,
              cacheRead,
              cacheCreation: Number(evt.usage.cache_creation_input_tokens || 0),
              total: input + output,
              costUsd: Number(evt.total_cost_usd || 0),
              turns: Number(evt.num_turns || 0),
              // Per model, helpers started by the session included (the CLI sums them into the result).
              models: modelBreakdown(evt.modelUsage),
            };
          }
          acc.onTurnResult?.(evt);
        }
      },
    },
    {
      id: 'codex',
      name: 'Codex CLI',
      shortName: 'codex',
      bin: env.CODEX_BIN || 'codex',
      installHint: 'npm install -g @openai/codex && codex login',
      tmuxCmd: 'codex resume --last || codex',
      supportsAudio: false,
      supportsImage: true,
      supportsEffort: true,
      listModels(resolvedBin) {
        return fetchCodexModels(resolvedBin);
      },
      buildArgs({ prompt, convId, imagePath, model, effort }) {
        ({ model, effort } = codexLaunchDefaults({ convId, model, effort }));
        const args = ['exec'];
        if (convId) args.push('resume', convId);
        args.push(
          '--json', '--skip-git-repo-check',
          '-c', 'sandbox_mode="workspace-write"',
          '-c', 'approval_policy="on-request"',
          '-c', 'approvals_reviewer="auto_review"',
        );
        if (model) args.push('-m', model);
        const extra = splitExtraArgs(env.CODEX_EXTRA_ARGS);
        if (extra.length) args.push(...extra);
        if (effort != null) {
          validateDelegateEffort('codex', effort);
          args.push('-c', `model_reasoning_effort=${JSON.stringify(effort)}`);
        }
        args.push(promptArg(prompt));
        if (imagePath) args.push('--image', ...(Array.isArray(imagePath) ? imagePath : [imagePath]));
        return args;
      },
      parseLine(line, acc) {
        if (!line.startsWith('{')) return;
        const evt = JSON.parse(line);
        if (evt.type === 'thread.started' && evt.thread_id) {
          acc.convId = evt.thread_id;
          acc.onInit?.(evt.thread_id);
        } else if (evt.type === 'item.started' && evt.item) {
          if (evt.item.type === 'command_execution') {
            acc.action = `💻 ${String(evt.item.command || '').replace(/\s+/g, ' ').slice(0, 65)}`;
          } else if (evt.item.type === 'file_change') {
            acc.action = t('✏️ Editing files...');
          } else if (evt.item.type === 'web_search') {
            acc.action = `🌐 ${String(evt.item.query || t('search...')).slice(0, 55)}`;
          } else if (evt.item.type === 'mcp_tool_call') {
            acc.action = `🔧 ${evt.item.tool || 'mcp'}`;
          }
        } else if (evt.type === 'item.completed' && evt.item) {
          const item = evt.item;
          if (item.type === 'agent_message' || item.type === 'message') {
            let text = '';
            if (typeof item.text === 'string') text = item.text;
            else if (Array.isArray(item.content)) {
              text = item.content.map((c) => c.text || '').filter(Boolean).join('\n');
            }
            if (text) {
              acc.streamed += (acc.streamed ? '\n' : '') + text;
              acc.finalText = text;
              acc.action = t('✍️ Writing the reply...');
            }
          }
        } else if (evt.type === 'error' || evt.type === 'turn.failed') {
          const detail = evt.error?.message ?? evt.message;
          if (typeof detail === 'string') acc.cliError = detail.slice(-4000);
          if (evt.type === 'turn.failed') acc.status = 'ERROR';
        } else if (evt.type === 'turn.completed') {
          acc.status = 'SUCCESS';
          if (evt.usage) {
            const input = Number(evt.usage.input_tokens || 0);
            const output = Number(evt.usage.output_tokens || 0);
            const cacheRead = Number(evt.usage.cached_input_tokens || 0);
            acc.usage = { input, output, thinking: 0, cacheRead, total: input + output, costUsd: 0 };
          }
        }
      },
    },
    {
      id: 'gemini',
      streamsDeltas: true,
      name: 'Gemini CLI',
      shortName: 'gemini',
      bin: env.GEMINI_BIN || 'gemini',
      installHint: 'npm install -g @google/gemini-cli && gemini',
      tmuxCmd: 'gemini -r latest || gemini',
      supportsAudio: true,
      supportsImage: true,
      supportsEffort: false,
      listModels() {
        return [
          { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' },
          { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash' },
        ];
      },
      buildArgs({ prompt, convId, model }) {
        const args = ['-p', promptArg(prompt), '--output-format', 'stream-json'];
        if (convId) args.push('--resume', convId);
        if (model) args.push('-m', model);
        const extra = splitExtraArgs(env.GEMINI_EXTRA_ARGS);
        if (extra.length) args.push(...extra);
        else args.push('--yolo');
        return args;
      },
      parseLine(line, acc) {
        if (!line.startsWith('{')) return;
        const evt = JSON.parse(line);
        if (evt.session_id) {
          const first = !acc.convId;
          acc.convId = evt.session_id;
          if (first) acc.onInit?.(evt.session_id);
        }
        if (evt.type === 'tool_use') {
          acc.action = formatToolAction(evt.tool_name || evt.name, evt.parameters || evt.input);
        } else if (evt.type === 'message' && evt.role === 'assistant' && typeof evt.content === 'string') {
          acc.streamed += evt.content;
          acc.action = t('✍️ Writing the reply...');
        } else if (evt.type === 'result') {
          if (typeof evt.response === 'string') acc.finalText = evt.response;
          acc.status = evt.status === 'error' ? 'ERROR' : 'SUCCESS';
          if (evt.stats) {
            const input = Number(evt.stats.input_tokens || 0);
            const output = Number(evt.stats.output_tokens || 0);
            acc.usage = { input, output, thinking: 0, cacheRead: 0, total: input + output, costUsd: 0 };
          }
        }
      },
    },
  ];

  const claudeAgent = builtin.find((agent) => agent.id === 'claude');
  const codexClaudeProxyUrl = (env.CODEX_CLAUDE_PROXY_URL || '').trim();
  if (codexClaudeProxyUrl) {
    const codexIdx = builtin.findIndex((agent) => agent.id === 'codex');
    const codexCliBin = env.CODEX_BIN || 'codex';
    const proxySettings = {
      env: {
        ANTHROPIC_BASE_URL: codexClaudeProxyUrl,
        ANTHROPIC_AUTH_TOKEN: 'PROXY_MANAGED',
        CLAUDE_CODE_AUTO_MODE_SERVER: '0',
      },
    };
    builtin[codexIdx] = {
      ...claudeAgent,
      id: 'codex',
      name: t('Codex (via Claude Code)'),
      shortName: 'codex',
      claudeFramework: true,
      proxyUrl: codexClaudeProxyUrl,
      installHint: t('Set up Claude Code and the local cc-switch proxy'),
      tmuxCmd: 'codex resume --last || codex',
      listModels() {
        return fetchCodexModels(findBinary(codexCliBin));
      },
      buildArgs({ prompt, convId, model, effort, bridgePath, disallowedTools, settings, liveStdin, appendSystemPrompt, forkSession }) {
        ({ model, effort } = codexLaunchDefaults({ convId, model, effort }));
        const mergedDisallowed = [...new Set([...(Array.isArray(disallowedTools) ? disallowedTools : []), 'WebSearch'])];
        const mergedSettings = settings && typeof settings === 'object'
          ? { ...settings, env: { ...proxySettings.env, ...(settings.env || {}) } }
          : proxySettings;
        return claudeAgent.buildArgs({
          prompt,
          convId,
          model,
          effort,
          bridgePath,
          disallowedTools: mergedDisallowed,
          settings: mergedSettings,
          liveStdin,
          appendSystemPrompt,
          forkSession,
        });
      },
    };
  }
  builtin.push({
    ...claudeAgent,
    id: 'vast',
    name: t('Vast · open model'),
    shortName: 'vast',
    supportsImage: false,
    installHint: t('Set up orbit-vast@.service and Claude Code on the server'),
    supportsEffort: false,
    // Open models get the ready toolkit (search, fetch, workspace, optional browser/userbot) without extra setup.
    buildArgs(opts) {
      const extraMcpServers = toolkitMcpServers(env);
      const browser = Boolean(extraMcpServers[TOOLKIT_SERVERS.browser]);
      // The served models are text-only: an image tool result makes vLLM answer 400 and kills the turn. Page text comes from browser_snapshot.
      const blind = browser ? [`mcp__${TOOLKIT_SERVERS.browser}__browser_take_screenshot`] : [];
      // One web fetcher (the toolkit's web_fetch) and no second copy of the bridge the host's user config may also define.
      // Publishing goes through the bot's owner button (channel.mjs), never through a model that has just read untrusted pages.
      const publish = extraMcpServers[TOOLKIT_SERVERS.telegram] ? [`mcp__${TOOLKIT_SERVERS.telegram}__tg_publish`] : [];
      const disallowedTools = [...new Set([...(Array.isArray(opts.disallowedTools) ? opts.disallowedTools : []), ...blind, ...publish, 'WebFetch', ...duplicateBridgeServers(env).map((name) => `mcp__${name}`)])];
      let settings = opts.settings;
      if (browser) {
        const guard = { matcher: `mcp__${TOOLKIT_SERVERS.browser}__.*`, hooks: [{ type: 'command', command: `${JSON.stringify(process.execPath)} ${JSON.stringify(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'vast-browser-guard.mjs'))}` }] };
        const base = typeof settings === 'string' ? JSON.parse(settings) : (settings || {});
        settings = { ...base, hooks: { ...(base.hooks || {}), PreToolUse: [...(base.hooks?.PreToolUse || []), guard] } };
      }
      return claudeAgent.buildArgs({ ...opts, extraMcpServers, settings, disallowedTools, appendSystemPrompt: withVastPrompt(opts.appendSystemPrompt, { role: opts.role, codeMode: opts.codeMode, bridge: bridgeServerName(env) }) });
    },
    listModels() { return [{ id: 'workbench-model', label: t('Model of the current Vast session') }]; },
  });
  // Optional custom agents from agents.custom.json
  const customPath = path.join(botDir, 'agents.custom.json');
  if (fs.existsSync(customPath)) {
    try {
      const customList = JSON.parse(fs.readFileSync(customPath, 'utf8'));
      if (Array.isArray(customList)) {
        for (const item of customList) {
          if (!item?.id || !item?.bin) continue;
          const templateArgs = Array.isArray(item.args) ? item.args : ['-p', '{prompt}'];
          builtin.push({
            id: String(item.id),
            name: String(item.name || item.id),
            shortName: String(item.shortName || item.id),
            streamsDeltas: true,
            bin: String(item.bin),
            installHint: String(item.installHint || t('Install the {bin} binary', { bin: item.bin })),
            tmuxCmd: String(item.tmuxCmd || item.bin),
            supportsAudio: Boolean(item.supportsAudio),
            supportsImage: item.supportsImage !== false,
            supportsEffort: false,
            listModels() { return Array.isArray(item.models) ? item.models : []; },
            buildArgs({ prompt, convId }) {
              return templateArgs
                .map((a) => (a === '{prompt}' ? promptArg(prompt) : String(a).replace('{prompt}', prompt).replace('{convId}', convId || '')))
                .filter((a, idx, arr) => !(a === '' && idx > 0 && /^--?(resume|conversation|session)/.test(arr[idx - 1])));
            },
            parseLine(line, acc) {
              acc.streamed += (acc.streamed ? '\n' : '') + line;
              acc.finalText = acc.streamed;
            },
          });
        }
      }
    } catch (err) {
      console.error('Failed to load agents.custom.json:', err.message);
    }
  }

  const byId = new Map(builtin.map((a) => [a.id, a]));

  return {
    list() {
      return builtin.map((a) => ({
        ...a,
        resolvedBin: findBinary(a.bin),
      }));
    },
    get(id) {
      const a = byId.get(id) || builtin[0];
      return { ...a, resolvedBin: findBinary(a.bin) };
    },
    getExact(id) {
      const a = byId.get(id);
      return a ? { ...a, resolvedBin: findBinary(a.bin) } : null;
    },
  };
}

export { SEARCH_PATH };
