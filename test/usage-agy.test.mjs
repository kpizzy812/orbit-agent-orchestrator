import test from 'node:test';
process.env.ORBIT_LANG = 'en';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { agyLimitsLine, agyWindows, askAgyUsage, createAgyMeter, otherLimitsLine, parseAgyUsage } from '../src/bot/usage-agy.mjs';
import { weekSnapshot, weekText } from '../src/bot/usage-week.mjs';
import { usageSnapshot, usageText } from '../src/bot/usage-report.mjs';
import { createUsageService } from '../src/bot/usage-plan.mjs';

const MIN = 60_000, NOW = Date.UTC(2026, 11, 28, 5);
const bucket = (id, window, left, reset) => ({ id, window, remaining_fraction: left, ...(reset ? { reset_time: reset } : {}) });
const output = (groups, status = 'SUCCESS') => `${JSON.stringify({ status, response: 'text', command: { name: 'usage', data: { groups } } })}\n`;
const REAL = output([
  { name: 'Gemini Models', buckets: [bucket('gemini-weekly', 'weekly', 0.82, '2026-12-31T20:33:36Z'), bucket('gemini-5h', '5h', 0.99, '2026-12-28T09:04:54Z')] },
  { name: 'Claude and GPT models', buckets: [bucket('3p-weekly', 'weekly', 1), bucket('3p-5h', '5h', 1)] },
]);

test('what the CLI says is left is kept as spent; an empty reset time stays empty', () => {
  const r = parseAgyUsage(REAL, NOW);
  assert.deepEqual(r.groups.map((g) => [g.key, g.name]), [['gemini', 'Gemini'], ['3p', 'Claude and GPT']]);
  assert.deepEqual(r.groups[0].week, { used: 0.18, resetsAt: Date.parse('2026-12-31T20:33:36Z') });
  assert.equal(r.groups[0].fiveHour.used, 0.01);
  assert.deepEqual(r.groups[1].week, { used: 0, resetsAt: null });
  assert.deepEqual(agyWindows(r)['3p'], { week: { u: 0, r: null }, five_hour: { u: 0, r: null } });
  assert.deepEqual(agyLimitsLine(r), { v: 1, kind: 'limits', agent: 'agy', at: NOW, windows: agyWindows(r) });
  assert.equal(agyLimitsLine(null), null);
});

test('another format, a failed status or an impossible figure give no data', () => {
  for (const text of ['', 'Please sign in: https://example.test', '{"status":"SUCCESS"}', output([], 'SUCCESS'), output([{ name: 'X', buckets: [bucket('x-weekly', 'weekly', 82)] }]),
    output([{ name: 'X', buckets: [bucket('x-day', 'daily', 0.5)] }]), REAL.replace('SUCCESS', 'ERROR')]) assert.equal(parseAgyUsage(text, NOW), null, text.slice(0, 80));
});

test('a CLI that answers, exits with an error, hangs or is missing: a result or null, soon', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-agy-'));
  const cli = (name, body) => { const file = path.join(dir, name); fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o700 }); return file; };
  try {
    fs.writeFileSync(path.join(dir, 'out.json'), REAL);
    assert.equal((await askAgyUsage({ bin: cli('ok', `cat '${dir}/out.json'`) })).groups.length, 2);
    assert.equal(await askAgyUsage({ bin: cli('out', 'echo not signed in; exit 1') }), null);
    const from = Date.now();
    assert.equal(await askAgyUsage({ bin: cli('hang', 'sleep 30 & sleep 30'), timeoutMs: 150 }), null);
    assert.ok(Date.now() - from < 5000);
    assert.equal(await askAgyUsage({ bin: path.join(dir, 'absent') }), null);
    assert.equal(await askAgyUsage({ bin: null }), null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('nothing shown waits for the CLI, and a failure replaces the old figures with no data', async () => {
  let clock = NOW, answer = () => parseAgyUsage(REAL, clock), calls = 0;
  const meter = createAgyMeter({ now: () => clock, ask: async () => { calls++; return answer(); } });
  assert.equal(meter.peek(), null, 'first look: asked in the background');
  await meter.read();
  assert.equal(meter.peek().groups.length, 2);
  assert.equal(calls, 1);
  meter.begin('a'); meter.begin('b');
  clock += MIN;
  const a = await meter.end('a');
  assert.deepEqual([a.before.at, a.after.at, a.shared], [NOW, clock, true]);
  answer = () => null;
  clock += MIN;
  const b = await meter.end('b');
  assert.equal(b.after, undefined);
  assert.equal(meter.peek(), null);
  assert.equal(await meter.end('nobody'), null);
});

test('spent and left are shown in the orchestrator line, /usage and the week, with no data said plainly', () => {
  const agy = parseAgyUsage(REAL, NOW);
  const line = otherLimitsLine({ agy, codex: { at: NOW, week: { used: 0.66, resetsAt: null } }, shown: { agy: true, codex: true }, tz: 'UTC+3', now: NOW });
  assert.match(line, /Codex: week: 66% used, 34% remaining;/);
  assert.match(line, /Antigravity Gemini: 5 hours: 1% used, 99% remaining \(resets [^)]+\), week: 18% used, 82% remaining/);
  assert.match(line, /Antigravity Claude and GPT: 5 hours: 0% used, 100% remaining, week: 0% used, 100% remaining\./);
  assert.match(otherLimitsLine({ agy: null, shown: { agy: true }, now: NOW }), /Antigravity: no data/);
  assert.equal(otherLimitsLine({ shown: {} }), '');

  const snap = usageSnapshot(createUsageService({ ledger: { records: () => [] }, getUsage: () => null, now: () => NOW }), { now: NOW });
  assert.match(usageText(snap, { agy }), /Antigravity · Gemini\n5 hours: 1% used, 99% remaining.*\nWeek: 18% used, 82% remaining/);
  assert.match(usageText(snap, { agy: null }), /Antigravity: no data/);
  assert.doesNotMatch(usageText(snap), /Antigravity/);

  const week = (groups) => weekText(weekSnapshot({ records: [agyLimitsLine(agy)], accounts: [{ name: 'Antigravity', groups }], now: NOW }));
  assert.match(week(agy.groups), /Antigravity: Gemini: 18% of the week spent, 82% left .*· Claude and GPT: 0% of the week spent, 100% left/);
  assert.match(week([]), /Antigravity: no data/);
});
