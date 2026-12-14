import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import test from 'node:test';
import { createShortcutTts } from '../src/voice/jarvis-tts.mjs';

const config = {
  python: process.env.RTC_PYTHON,
  espeak: process.env.RTC_ESPEAK,
  piperDir: process.env.RTC_PIPER_DIR,
};
const local = { skip: !Object.values(config).every(Boolean) && 'Requires local RTC Python and voices' };

test('Shortcut TTS is disabled without local configuration', () => {
  assert.equal(createShortcutTts(), null);
  assert.equal(createShortcutTts({ ...config, python: '' }), null);
  assert.equal(createShortcutTts({ python: process.execPath, espeak: process.execPath, piperDir: '/' }), null);
});

function setup(t) {
  const tts = createShortcutTts(config);
  assert.ok(tts);
  t.after(() => tts.shutdown());
  const launches = [];
  const spawn = ChildProcess.prototype.spawn;
  t.mock.method(ChildProcess.prototype, 'spawn', function (options) {
    launches.push({ child: this, options });
    return spawn.call(this, options);
  });
  return { tts, launches };
}

function checkWav(b) {
  assert.ok(Buffer.isBuffer(b));
  assert.equal(b.toString('ascii', 0, 4), 'RIFF');
  assert.equal(b.readUInt32LE(4), b.length - 8);
  assert.equal(b.toString('ascii', 8, 16), 'WAVEfmt ');
  assert.equal(b.readUInt16LE(20), 1);
  assert.equal(b.readUInt16LE(22), 1);
  assert.equal(b.readUInt32LE(24), 48000);
  assert.equal(b.readUInt16LE(34), 16);
  assert.equal(b.toString('ascii', 36, 40), 'data');
  assert.equal(b.readUInt32LE(40), b.length - 44);
  assert.ok(b.subarray(44).some(Boolean));
}

test('Shortcut TTS serializes both voices in one isolated process and reaps it on idle', local, async t => {
  const { tts, launches } = setup(t);
  const timers = t.mock.method(globalThis, 'setTimeout');
  const text = 'Good day!';
  const audio = await Promise.all([tts.speak(text), tts.speak(text, 'irina'), tts.speak(text, 'dmitri')]);
  audio.forEach(checkWav);
  assert.equal(launches.length, 1);
  const child = launches[0].child;
  assert.ok(!child.spawnargs.join(' ').includes(text));
  const keys = launches[0].options.envPairs.map(pair => pair.split('=')[0]);
  assert.deepEqual(keys.sort(), ['LANG', 'OPENBLAS_NUM_THREADS', 'PATH', 'RTC_ESPEAK', 'RTC_PIPER_DIR']);
  const idle = timers.mock.calls.findLast(call => call.arguments[1] === 120_000);
  idle.arguments[0]();
  assert.equal(child.killed, true);
  checkWav(await tts.speak('Here again.'));
  assert.equal(launches.length, 2);
});

test('Shortcut TTS bounds requests, recovers from exit and cancels pending work on shutdown', local, async t => {
  const { tts, launches } = setup(t);
  for (const text of ['  ', 'a'.repeat(1201), null, 'a\0b']) {
    await assert.rejects(tts.speak(text), { status: 400 });
  }
  await assert.rejects(tts.speak('Test', '../irina'), { status: 400 });
  assert.equal(launches.length, 0);
  const pending = Array.from({ length: 4 }, () => assert.rejects(tts.speak('Test'), { status: 503 }));
  await assert.rejects(tts.speak('Test'), { status: 429 });
  launches[0].child.kill('SIGKILL');
  await Promise.all(pending);
  checkWav(await tts.speak('Check.'));
  assert.equal(launches.length, 2);
  const last = tts.speak('End.');
  tts.shutdown();
  tts.shutdown();
  await assert.rejects(last, { status: 503 });
  await assert.rejects(tts.speak('Test'), { status: 503 });
  assert.equal(launches[1].child.killed, true);
});

test('Shortcut TTS kills a stalled worker at the synthesis deadline', local, async t => {
  const { tts, launches } = setup(t);
  const timers = t.mock.method(globalThis, 'setTimeout');
  const pending = tts.speak('Check.');
  timers.mock.calls.find(call => call.arguments[1] === 15_000).arguments[0]();
  await assert.rejects(pending, { status: 503 });
  assert.equal(launches[0].child.killed, true);
});
