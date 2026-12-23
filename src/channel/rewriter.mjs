// Runs the Claude CLI for one plain-text completion: no tools (unless `tools` names them, e.g. WebSearch), no project settings, no session kept. The prompt goes
// through stdin, so post text never shows up in a process list.
import { spawn } from 'node:child_process';

export const CHANNEL_MODEL = 'claude-sonnet-5-5';
export const CHANNEL_SCORE_MODEL = 'claude-haiku-5-5';   // relevance rating runs on every candidate: the cheap model is enough

export function claudeTextRunner({ bin, env = () => ({}), model = CHANNEL_MODEL, timeoutMs = 180_000, launch = spawn, cwd = '/tmp', maxChars = 20_000, system = '', tools = '' }) {
  return (prompt) => new Promise((resolve, reject) => {
    let out = '', done = false, child;
    const finish = (error, value) => {
      if (done) return;
      done = true; clearTimeout(timer);
      try { child?.kill('SIGKILL'); } catch { /* gone */ }
      error ? reject(error) : resolve(value);
    };
    const timer = setTimeout(() => finish(new Error('the model took too long')), timeoutMs);
    try {
      child = launch(bin, ['-p', '--model', model, '--output-format', 'text', '--tools', tools, ...(tools ? ['--allowedTools', tools] : []), '--setting-sources', '', '--strict-mcp-config',
        '--disable-slash-commands', '--no-session-persistence', '--permission-mode', 'dontAsk', ...(system ? ['--system-prompt', system] : [])],
      { cwd, env: typeof env === 'function' ? env() : env, stdio: ['pipe', 'pipe', 'ignore'] });
    } catch (error) { return finish(error); }
    child.stdout.on('data', (d) => { out += d; if (out.length > maxChars) finish(null, out.slice(0, maxChars)); });
    child.once('error', finish);
    child.once('close', (code) => finish(code === 0 || out.trim() ? null : new Error(`the model exited with code ${code}`), out));
    child.stdin.on('error', () => {});
    child.stdin.end(prompt);
  });
}
