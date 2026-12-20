import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { placeVoiceTask, ownerTurn } from '../src/voice/voice-queue.mjs';
import { voiceTiming } from '../src/voice/voice-turn.mjs';
import { createStateStore } from '../src/bot/state-store.mjs';
import { ghRunCwd, ghRunArgs, watchBackoff } from '../src/bot/deploy-watch.mjs';

const lead = (id, prompt, extra = {}) => ({ id, jobKey:'L', prompt, orchestra:{ leader:true, target:'orchestrator', ...extra } });
const report = id => ({ id, jobKey:'L', prompt:'report', orchestra:{ leader:true, target:'orchestrator', automatic:true, from:'w' } });

test('owner text goes ahead of automatic reports, FIFO, never ahead of running work', () => {
  const q = [report(1), report(2)];
  placeVoiceTask(q, lead(3, 'a', { callId:undefined }));
  assert.deepEqual(q.map(x => x.id), [3, 1, 2]);
  assert.equal(ownerTurn(report(9)), false);
});

test('consecutive owner turns in the same lane fold into one, reports stay behind', () => {
  const q = [report(1)];
  const voice = (id, text, callId = 'c') => lead(id, text, { voice:true, callId, requestId:`r${id}` });
  const a = voice(2, 'first'); a.queuedAt = 100;
  placeVoiceTask(q, a);
  const merges = [];
  placeVoiceTask(q, lead(3, 'text'), { onMerge:(t, f) => merges.push(f.length) });
  assert.equal(q.length, 3, 'voice and text are different lanes: not merged');
  placeVoiceTask(q, voice(4, 'second'));
  assert.deepEqual(q.map(x => x.id), [4, 3, 1]);
  assert.equal(q[0].prompt, 'first\nsecond');
  assert.equal(q[0].queuedAt, 100);
  assert.equal(q[0].orchestra.merged, 1);
  placeVoiceTask(q, lead(5, 'more text'), { onMerge:(t, f) => merges.push(f.length) });
  assert.deepEqual(q.map(x => x.id), [4, 5, 1]);
  assert.equal(q[1].prompt, 'text\nmore text');
  assert.deepEqual(merges, [1]);
});

test('different calls and approvals are never merged', () => {
  const q = [];
  placeVoiceTask(q, lead(1, 'a', { voice:true, callId:'x' }));
  placeVoiceTask(q, lead(2, 'b', { voice:true, callId:'y' }));
  placeVoiceTask(q, lead(3, 'c', { ownerApproval:{} }));
  assert.equal(q.length, 3);
});

test('voice.timing carries STT provider, stage offsets and merge count', () => {
  let t = 1000; const rows = [];
  const task = { id:7, queuedAt:900, orchestra:{ merged:2, trace:{ receivedAt:100, sttEndAt:700, provider:'groq', model:'m' } } };
  const f = voiceTiming(task, r => rows.push(r), () => t);
  t = 1500; f({ text:'hi', done:false });
  t = 2000; f({ text:'hi', done:true });
  assert.deepEqual(rows[0], { event:'voice.timing', task:7, wait_ms:100, first_text_ms:500, generation_ms:1000,
    stt_provider:'groq', stt_model:'m', stt_ms:600, stt_to_queue_ms:200, total_ms:1900, merged:2 });
});

test('state store survives overlapping async and sync writes and a missing directory', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-'));
  const file = path.join(dir, 'sub', 'state.json');
  let n = 0; const errors = [];
  const store = createStateStore(file, () => ({ n }), { delayMs:0, onError:(...a) => errors.push(a) });
  for (let i = 0; i < 20; i++) { n++; store.save(); if (i % 5 === 0) store.flushSync(); await new Promise(r => setImmediate(r)); }
  await store.flush();
  assert.deepEqual(errors, []);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).n, 20);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['state.json']);
});

test('gh run view gets a git cwd or -R, failing watches back off', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-'));
  const repo = path.join(dir, 'repo'); fs.mkdirSync(path.join(repo, '.git'), { recursive:true });
  assert.equal(ghRunCwd([dir, repo]), repo);
  assert.equal(ghRunCwd([dir, undefined]), null);
  assert.ok(ghRunArgs({ target:'12', repo:'o/r' }).join(' ').includes('-R o/r'));
  const w = {}; const b1 = watchBackoff(w, 0); Object.assign(w, b1);
  assert.equal(b1.retryAt, 20000); assert.equal(watchBackoff(w, 0).retryAt, 40000);
  assert.equal(watchBackoff({ failures:20 }, 0).retryAt, 300000);
});

test('pending Telegram audio and adjacent owner text keep separate queue entries', () => {
  const queue = [];
  const voice = (id) => ({ ...lead(id, 'voice placeholder'), telegramVoice: { fileId: `file-${id}` } });
  placeVoiceTask(queue, voice(1));
  placeVoiceTask(queue, lead(2, 'A text instruction'));
  placeVoiceTask(queue, voice(3));
  assert.deepEqual(queue.map(task => task.id), [1, 2, 3]);
  assert.equal(queue[1].prompt, 'A text instruction');
});
