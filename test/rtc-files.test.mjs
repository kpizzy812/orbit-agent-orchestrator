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
