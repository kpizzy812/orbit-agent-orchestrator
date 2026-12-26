// One plain-text completion from a CLI agent: no tools (unless `tools` names them for Claude, e.g. WebSearch), no project
// settings, no session kept. The post text goes through stdin, so it never shows up in a process list.
// An answer is accepted only when the CLI itself says the turn succeeded: exit code 0, a success result and no error
// event. Anything else (limit, sign-in failure, crash, empty answer, timeout) is a CliRunError, never a text.
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { cliTextFailure } from '../agents/cli-failure.mjs';
import { detectLimit } from '../bot/limit-queue.mjs';

export const CHANNEL_MODEL = 'claude-sonnet-5-5';
export const CHANNEL_SCORE_MODEL = 'claude-haiku-5-5';   // relevance rating runs on every candidate: the cheap model is enough

const MAX_OUTPUT = 4_000_000;   // the whole event stream; the answer itself is cut to maxChars
const AUTH = /authenticat|not logged in|\/login\b|invalid api key|oauth|unauthori[sz]ed|\b401\b|sign[- ]?in/i;

export class CliRunError extends Error {
  constructor(code, { until = null, detail = '', modelOnly = false } = {}) {
    super(`the model run failed: ${code}${detail ? ` (${detail})` : ''}`);
    this.code = code; this.until = until; this.modelOnly = modelOnly; // modelOnly: the limit of one model, not of the account
  }
}

function failure({ exitCode, stderr, said, rateLimit, authEvent }) {
  const tail = `${stderr}`.slice(-1500);
  const short = String(said || '').length < 600 ? String(said || '') : '';
  if (authEvent) return new CliRunError('auth');
  const limit = detectLimit({ exitCode: exitCode || 1, status: 'ERROR', stderr: tail, text: short, rateLimit });
  if (limit) return new CliRunError('limit', { until: limit.until, modelOnly: /\b(?:opus|sonnet|haiku|fable)\b[^\n]{0,20}\blimit\b/i.test(`${tail}\n${short}`) });
  if (AUTH.test(`${tail}\n${short}`)) return new CliRunError('auth');
  return new CliRunError('error', { detail: `exit ${exitCode}` });
}

// Spawns the CLI, feeds `input`, collects its JSON events and lets `read` judge them.
function runCli({ bin, args, env, cwd, input, timeoutMs, launch, read }) {
  return new Promise((resolve, reject) => {
    let out = '', err = '', done = false, child;
    const finish = (error, value) => {
      if (done) return;
      done = true; clearTimeout(timer);
      try { child?.kill('SIGKILL'); } catch { /* gone */ }
      error ? reject(error) : resolve(value);
    };
    const events = () => out.split('\n').flatMap((line) => {
      if (!line.startsWith('{')) return [];
      try { return [JSON.parse(line)]; } catch { return []; }
    });
    const timer = setTimeout(() => finish(new CliRunError('timeout')), timeoutMs);
    try {
      child = launch(bin, args, { cwd, env: typeof env === 'function' ? env() : env, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (error) { return finish(new CliRunError('error', { detail: error.code || 'spawn' })); }
    child.stdout.setEncoding?.('utf8');
    child.stdout.on('data', (d) => { out += d; if (out.length > MAX_OUTPUT) finish(new CliRunError('error', { detail: 'output too large' })); });
    child.stderr?.on('data', (d) => { err = `${err}${d}`.slice(-4000); });
    child.once('error', (error) => finish(new CliRunError('error', { detail: error.code || 'spawn' })));
    child.once('close', (code) => {
      try {
        const text = read({ code, events: events(), stderr: err }).trim();
        if (!text) return finish(new CliRunError('empty'));
        if (cliTextFailure(text)) return finish(failure({ exitCode: code, stderr: err, said: text }));
        finish(null, text);
      } catch (error) { finish(error); }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

export function claudeTextRunner({ bin, env = () => ({}), model = CHANNEL_MODEL, timeoutMs = 180_000, launch = spawn, cwd = '/tmp', maxChars = 20_000, system = '', tools = '' }) {
  const args = ['-p', '--model', model, '--output-format', 'stream-json', '--verbose', '--tools', tools, ...(tools ? ['--allowedTools', tools] : []),
    '--setting-sources', '', '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence', '--permission-mode', 'dontAsk',
    ...(system ? ['--system-prompt', system] : [])];
  return (prompt) => runCli({ bin, args, env, cwd, input: prompt, timeoutMs, launch, read: ({ code, events, stderr }) => {
    const result = events.findLast((e) => e.type === 'result' && !e.parent_tool_use_id);
    const errors = events.filter((e) => e.type === 'assistant' && (e.error || e.isApiErrorMessage));
    const ok = code === 0 && result && !result.is_error && (!result.subtype || result.subtype === 'success') && !errors.length;
    if (ok) return String(result.result || '').slice(0, maxChars);
    const rateLimit = events.findLast((e) => e.type === 'rate_limit_event')?.rate_limit_info || null;
    const said = result?.result || errors.at(-1)?.message?.content?.map?.((b) => b.text || '').join('') || '';
    throw failure({ exitCode: code, stderr, said, rateLimit, authEvent: errors.some((e) => e.error === 'authentication_failed') });
  } });
}

export function codexTextRunner({ bin, env = () => ({}), model, effort = 'medium', timeoutMs = 180_000, launch = spawn, cwd = '/tmp', maxChars = 20_000 }) {
  const args = ['exec', '--ephemeral', '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check', '--sandbox', 'read-only',
    '--disable', 'shell_tool', '--disable', 'multi_agent', '-c', 'web_search="disabled"', '-c', 'approval_policy="never"',
    '-c', `model_reasoning_effort="${effort}"`, '--model', model, '--json', '-'];
  return (prompt, { system = '' } = {}) => runCli({ bin, args, env, cwd, input: system ? `${system}\n\n${prompt}` : prompt, timeoutMs, launch, read: ({ code, events, stderr }) => {
    const failed = events.filter((e) => e.type === 'turn.failed' || e.type === 'error');
    const said = events.findLast((e) => e.type === 'item.completed' && e.item?.type === 'agent_message')?.item?.text || '';
    // A retried stream error may precede a completed turn: only the outcome of the turn counts.
    if (code === 0 && events.some((e) => e.type === 'turn.completed') && !events.some((e) => e.type === 'turn.failed')) return said.slice(0, maxChars);
    const detail = failed.map((e) => e.error?.message ?? e.message ?? '').join('\n');
    throw failure({ exitCode: code, stderr: `${stderr}\n${detail}`, said: '' });
  } });
}

// One image from Codex with a reference picture. Nothing but image generation is wanted from it, so shell, search and
// helpers are off and it starts in an empty folder. Answers the folder the CLI saved the picture to.
export function codexImageRunner({ bin, env = () => ({}), model, effort, timeoutMs = 300_000, launch = spawn, cwd = '/tmp' }) {
  return (prompt, reference) => {
    const own = typeof env === 'function' ? env() : env;
    const args = ['exec', '--ephemeral', '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check', '--sandbox', 'read-only',
      '--disable', 'shell_tool', '--disable', 'multi_agent', '-c', 'web_search="disabled"', '-c', 'approval_policy="never"',
      '-c', `model_reasoning_effort="${effort}"`, '--model', model, '--image', reference, '--json', '-'];
    const home = own.CODEX_HOME || join(own.HOME || homedir(), '.codex');
    return runCli({ bin, args, env: own, cwd, input: prompt, timeoutMs, launch, read: ({ code, events, stderr }) => {
      const thread = events.find((e) => e.type === 'thread.started')?.thread_id || '';
      if (code === 0 && /^[\w-]{8,}$/.test(thread) && events.some((e) => e.type === 'turn.completed') && !events.some((e) => e.type === 'turn.failed')) return join(home, 'generated_images', thread);
      const detail = events.filter((e) => e.type === 'turn.failed' || e.type === 'error').map((e) => e.error?.message ?? e.message ?? '').join('\n');
      throw failure({ exitCode: code, stderr: `${stderr}\n${detail}`, said: '' });
    } });
  };
}

export function agyTextRunner({ bin, env = () => ({}), model = '', timeoutMs = 180_000, launch = spawn, cwd = '/tmp', maxChars = 20_000 }) {
  const args = ['-p', '', '--input-format', 'stream-json', '--output-format', 'stream-json', '--sandbox', '--mode', 'plan',
    '--settings', JSON.stringify({ permissions: { deny: ['*'] } }), ...(model ? ['--model', model] : [])];
  return (prompt, { system = '' } = {}) => {
    const input = `${JSON.stringify({ event: 'user', message: { content: system ? `${system}\n\n${prompt}` : prompt } })}\n`;
    return runCli({ bin, args, env, cwd, input, timeoutMs, launch, read: ({ code, events, stderr }) => {
      const result = events.findLast((e) => e.event === 'result')?.result;
      if (code === 0 && result?.status === 'SUCCESS') return String(result.response || '').slice(0, maxChars);
      throw failure({ exitCode: code, stderr: `${stderr}\n${result?.error || ''}\n${result?.response || ''}`, said: '' });
    } });
  };
}

// Tries the executors one after another. An executor: { id, label, until (known limit, 0: none), run(prompt, opts),
// limited?(error) }. When none answers, the error `no_executor` says why for each and when the first limit ends.
export function createFallbackRunner({ executors, now = Date.now, log = () => {} }) {
  return async (prompt, opts = {}) => {
    const failures = [];
    for (const e of executors(opts)) {
      if (e.until > now()) { failures.push({ label: e.label, code: 'limit', until: e.until }); continue; }
      try { return await e.run(prompt, opts); } catch (error) {
        const code = error.code && error instanceof CliRunError ? error.code : 'error';
        failures.push({ label: e.label, code, until: error.until || null });
        log({ event: 'channel_executor_failed', executor: e.id, code });
        if (code === 'limit') e.limited?.(error);
      }
    }
    const resets = failures.filter((f) => f.code === 'limit' && f.until > now()).map((f) => f.until);
    throw Object.assign(new Error('no executor could answer'), { code: 'no_executor', failures, until: resets.length ? Math.min(...resets) : null });
  };
}
