import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAgentRegistry, findBinary, clearBinaryCache, prewarmModels } from '../src/agents/agents.mjs';

test('agy model list never blocks the event loop on a slow CLI and fills in afterwards', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-resp-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'slow-agy.mjs');
  fs.writeFileSync(bin, '#!/usr/bin/env node\nconst e=Date.now()+1200;while(Date.now()<e);console.log("m1\\tModel One");\n', { mode: 0o700 });
  const reg = createAgentRegistry({ AGY_BIN: bin });
  const agy = reg.getExact('agy');
  const t0 = performance.now();
  assert.deepEqual(agy.listModels(agy.resolvedBin), []);
  assert.ok(performance.now() - t0 < 150, 'listModels must return immediately');
  let ticks = 0; const iv = setInterval(() => { ticks++; }, 20);
  await prewarmModels(reg);
  clearInterval(iv);
  assert.ok(ticks >= 20, `event loop kept running during refresh (ticks=${ticks})`);
  assert.deepEqual(agy.listModels(agy.resolvedBin), [{ id: 'm1', label: 'Model One' }]);
});

test('findBinary caches lookups (including misses) until cleared', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bin-'));
  t.after(() => { fs.rmSync(dir, { recursive: true, force: true }); clearBinaryCache(); });
  clearBinaryCache();
  const bin = path.join(dir, 'tool');
  assert.equal(findBinary(bin), null);
  fs.writeFileSync(bin, '#!/bin/sh\n', { mode: 0o700 });
  assert.equal(findBinary(bin), null, 'cached miss');
  clearBinaryCache();
  assert.equal(findBinary(bin), bin);
  const missing = 'definitely-not-installed-xyz';
  findBinary(missing);
  const t0 = performance.now();
  for (let i = 0; i < 200; i++) findBinary(missing);
  assert.ok(performance.now() - t0 < 20, 'repeated lookups must not fork `which`');
});
