import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluate, normalizeUrl } from '../scripts/vast-browser-guard.mjs';

const P = 'mcp__orbit-browser__';
function play(steps, opts) {
  let state = {}, now = 1000;
  return steps.map(([tool, input]) => { const r = evaluate(state, P + tool, input, (now += 1000), opts); state = r.state; return r; });
}

test('a second navigation to the page we are on is refused, a different URL is fine', () => {
  const r = play([['browser_navigate', { url: 'https://example.com' }], ['browser_snapshot', {}], ['browser_navigate', { url: 'https://example.com/' }], ['browser_navigate', { url: 'https://example.com/#top' }], ['browser_navigate', { url: 'https://example.org' }]]);
  assert.deepEqual(r.map((x) => x.allow), [true, true, false, false, true]);
  assert.match(r[2].message, /already on https:\/\/example\.com/);
  assert.equal(normalizeUrl('https://example.com/#a'), 'https://example.com');
});

test('a repeated full snapshot is refused until the page may have changed', () => {
  const r = play([['browser_navigate', { url: 'https://a.test' }], ['browser_snapshot', {}], ['browser_snapshot', {}], ['browser_snapshot', { target: 'e1' }], ['browser_click', { ref: 'e5' }], ['browser_snapshot', {}], ['browser_snapshot', {}]]);
  assert.deepEqual(r.map((x) => x.allow), [true, true, false, true, true, true, false]);
  assert.match(r[2].message, /not changed/);
});

test('a click lets the same URL be opened again; navigation resets the snapshot freshness', () => {
  const r = play([['browser_navigate', { url: 'https://a.test' }], ['browser_snapshot', {}], ['browser_navigate', { url: 'https://b.test' }], ['browser_snapshot', {}]]);
  assert.deepEqual(r.map((x) => x.allow), [true, true, true, true]);
});

test('calls are capped in a window and the window slides', () => {
  const r = play(Array.from({ length: 6 }, (_, i) => ['browser_click', { ref: `e${i}` }]), { maxCalls: 4 });
  assert.deepEqual(r.map((x) => x.allow), [true, true, true, true, false, false]);
  assert.match(r[4].message, /limit reached/);
  const old = evaluate({ calls: [0, 1, 2, 3], url: null, fresh: false }, `${P}browser_click`, {}, 20 * 60_000, { maxCalls: 4 });
  assert.equal(old.allow, true);
});

test('the hook process: exit 2 with a message on a repeat, state kept per session, bad input lets the call through', () => {
  const script = fileURLToPath(new URL('../scripts/vast-browser-guard.mjs', import.meta.url));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-'));
  const run = (input) => { try { execFileSync(process.execPath, [script], { input, env: { ...process.env, AGY_BROWSER_GUARD_DIR: dir }, stdio: ['pipe', 'pipe', 'pipe'] }); return { code: 0 }; } catch (e) { return { code: e.status, err: String(e.stderr) }; } };
  const nav = (sid, url) => JSON.stringify({ session_id: sid, tool_name: `${P}browser_navigate`, tool_input: { url } });
  assert.equal(run(nav('s1', 'https://a.test')).code, 0);
  const again = run(nav('s1', 'https://a.test'));
  assert.equal(again.code, 2);
  assert.match(again.err, /already on/);
  assert.equal(run(nav('s2', 'https://a.test')).code, 0);
  assert.equal(run('not json').code, 0);
});
