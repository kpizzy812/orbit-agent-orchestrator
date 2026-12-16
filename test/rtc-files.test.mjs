import test from 'node:test';
import assert from 'node:assert/strict';
import { statSync, chmodSync } from 'node:fs';
import { shareWorkerCode } from '../src/voice/rtc-files.mjs';

test('worker sources are readable by the unprivileged rtc user after a umask-077 deploy', () => {
  const dir = new URL('../src/voice/rtc/', import.meta.url).pathname;
  const orig = [statSync(dir).mode & 0o777, statSync(dir + 'worker.py').mode & 0o777];
  try {
    chmodSync(dir + 'worker.py', 0o600); chmodSync(dir, 0o700);
    shareWorkerCode();
    assert.equal(statSync(dir).mode & 0o005, 0o005);
    assert.equal(statSync(dir + 'worker.py').mode & 0o004, 0o004);
    assert.equal(statSync(dir + 'shortcut_tts.py').mode & 0o004, 0o004);
  } finally { chmodSync(dir, orig[0]); chmodSync(dir + 'worker.py', orig[1]); }
});

test('directories above the worker become traversable, but only up to the repo root', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = mkdtempSync(join(tmpdir(), 'rtc-'));
  const rtc = join(root, 'src', 'voice', 'rtc');
  mkdirSync(rtc, { recursive: true });
  writeFileSync(join(root, 'package.json'), '{}');
  writeFileSync(join(rtc, 'worker.py'), '');
  for (const d of [join(root, 'src', 'voice'), join(root, 'src')]) chmodSync(d, 0o700);
  chmodSync(root, 0o700); chmodSync(rtc, 0o700);
  shareWorkerCode(console.warn, rtc + '/');
  assert.equal(statSync(join(root, 'src')).mode & 0o001, 0o001);
  assert.equal(statSync(join(root, 'src', 'voice')).mode & 0o001, 0o001);
  assert.equal(statSync(join(root, 'src', 'voice')).mode & 0o004, 0, 'no listing for others');
  assert.equal(statSync(root).mode & 0o007, 0, 'repo root untouched');
  assert.equal(statSync(rtc).mode & 0o005, 0o005);
});
