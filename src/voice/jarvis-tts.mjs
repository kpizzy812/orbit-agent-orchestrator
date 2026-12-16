import { spawn } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { shareWorkerCode } from './rtc-files.mjs';

const script = fileURLToPath(new URL('./rtc/shortcut_tts.py', import.meta.url));
const error = (status, message) => Object.assign(new Error(message), { status });
const unavailable = () => error(503, 'Local speech unavailable');

export function createShortcutTts({ python, espeak, piperDir } = {}) {
  if (!python || !espeak || !piperDir) return null;
  try {
    for (const bin of [python, espeak]) accessSync(bin, constants.X_OK);
    accessSync(script, constants.R_OK);
    shareWorkerCode();
    for (const voice of ['dmitri', 'irina']) {
      const model = resolve(piperDir, `ru_RU-${voice}-medium.onnx`);
      accessSync(model, constants.R_OK);
      accessSync(model + '.json', constants.R_OK);
    }
  } catch { return null; }

  let current, closed = false;
  function start() {
    const child = spawn(resolve(python), ['-I', '-B', '-u', script], {
      cwd: '/', stdio: ['pipe', 'pipe', 'ignore'],
      env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', OPENBLAS_NUM_THREADS: '1',
        RTC_ESPEAK: resolve(espeak), RTC_PIPER_DIR: resolve(piperDir) },
    });
    // Only the active deadline keeps Node alive. Parent exit closes stdin.
    child.unref();
    child.stdin.unref();
    child.stdout.unref();
    const queue = [];
    let timer, chunks = [], size = 0, expected = 0;
    const session = { enqueue, stop };
    function stop() {
      if (current !== session) return;
      current = null;
      clearTimeout(timer);
      child.stdin.destroy();
      child.stdout.destroy();
      child.kill('SIGKILL');
      for (const job of queue.splice(0)) job.reject(unavailable());
    }
    function sendNext() {
      clearTimeout(timer);
      if (!queue.length) {
        timer = setTimeout(stop, 120_000).unref();
        return;
      }
      timer = setTimeout(stop, 15_000);
      child.stdin.write(queue[0].line);
    }
    function enqueue(line) {
      if (queue.length >= 4) throw error(429, 'Speech queue full');
      return new Promise((resolve, reject) => {
        queue.push({ line, resolve, reject });
        if (queue.length === 1) sendNext();
      });
    }
    child.on('error', stop);
    child.once('close', stop);
    child.stdin.on('error', stop);
    child.stdout.on('error', stop);
    child.stdout.on('data', chunk => {
      if (current !== session || !queue.length) return stop();
      chunks.push(chunk);
      size += chunk.length;
      if (!expected) {
        if (size < 12) return;
        const header = Buffer.concat(chunks, 12);
        if (header.toString('latin1', 0, 4) !== 'RIFF' || header.toString('latin1', 8) !== 'WAVE') return stop();
        expected = header.readUInt32LE(4) + 8;
        if (expected <= 44 || expected > 44 + 150 * 96000) return stop();
      }
      if (size > expected) return stop();
      if (size < expected) return;
      const wav = Buffer.concat(chunks, size);
      if (wav.readUInt32LE(40) !== size - 44) return stop();
      chunks = [];
      size = expected = 0;
      queue.shift().resolve(wav);
      sendNext();
    });
    return session;
  }

  async function speak(text, voice = 'dmitri') {
    if (closed) throw unavailable();
    if (typeof text !== 'string' || text.length > 1200 || !text.trim() || text.includes('\0') ||
        !['dmitri', 'irina'].includes(voice)) throw error(400, 'Invalid speech request');
    current ??= start();
    return current.enqueue(JSON.stringify({ text: text.trim(), voice }) + '\n');
  }
  function shutdown() {
    closed = true;
    current?.stop();
  }
  return { speak, shutdown };
}
