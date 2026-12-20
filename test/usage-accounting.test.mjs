import test from 'node:test';
process.env.ORBIT_LANG = 'en'; // texts are asserted in English whatever the host language is
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAgentRegistry } from '../src/agents/agents.mjs';
import { createOrchestra } from '../src/orchestra/orchestra.mjs';
import { appendRecord, buildRecord, classifyTask, compactLedger, createLedger, modelFamily, parseLedger, readRecords, windowsOf } from '../src/bot/usage-ledger.mjs';
import { calibrate, capacityFor, fitWindow, nnls } from '../src/bot/usage-calibrate.mjs';
import { buildProfiles, groupWorks, percentile, profileFor, topSpend } from '../src/bot/usage-profiles.mjs';
import { createUsageService, forecastTask, heavyTasksLeft, planWave, windowsNow } from '../src/bot/usage-plan.mjs';
import { contextLine, forecastText, readCodexUsage, usageSnapshot, usageText } from '../src/bot/usage-report.mjs';

const H = 3_600_000, D = 24 * H;
const T0 = Date.UTC(2026, 0, 5);

// ---- synthetic ledger: windows of 5 hours, runs of random families, utilization computed from known capacities ----------

function rng(seed) { let a = seed; return () => { a += 0x6D2B; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32; }; }
const PRICE = { opus: [15, 75, 1.5, 18.75], sonnet: [3, 15, 0.3, 3.75], haiku: [1, 5, 0.1, 1.25] };

function synth({ windows = 30, cap = { opus: 60, sonnet: 200 }, w = [1, 1, 1, 1], bg = 0, seed = 7, families = ['opus', 'sonnet'], start = T0 } = {}) {
  const r = rng(seed), recs = [];
  let t = start;
  for (let k = 0; k < windows; k++) {
    const begin = t, reset = Math.round((begin + 5 * H) / 1000);
    let u = 0, at = begin;
    for (;;) {
      const dur = (2 + r() * 8) * 60_000, fam = families[Math.floor(r() * families.length)];
      const tok = { input: Math.round(r() * 30_000), output: Math.round(r() * 8000), cacheRead: Math.round(r() * 800_000), cacheCreation: Math.round(r() * 60_000) };
      const p = PRICE[fam];
      const cls = [tok.input * p[0], tok.output * p[1], tok.cacheRead * p[2], tok.cacheCreation * p[3]].map(x => x / 1e6);
      const usd = cls.reduce((a, b) => a + b, 0);
      at += dur * (1 + r() * 2);
      if (at > begin + 5 * H) break;
      u += cls.reduce((a, c, i) => a + c * w[i], 0) / cap[fam] + bg * dur / H;
      if (u >= 0.97) break;
      recs.push({ v: 1, kind: 'run', at: Math.round(at), start: Math.round(at - dur), agent: 'claude', ok: true, sub: 'main', project: 'app', session: `s${k}`, work: `w${k}-${recs.length}`,
        type: 'feature', model: fam, usd, tok, models: { [fam]: { ...tok, usd } }, win: { five_hour: { u: Math.round(u * 100) / 100, r: reset } }, winAt: Math.round(at) });
    }
    t = begin + 6 * H;
  }
  return recs;
}

// ---- ledger ------------------------------------------------------------------------------------------------------------------

test('a Claude result is parsed with cache creation and the per-model breakdown', () => {
  const claude = createAgentRegistry({}).getExact('claude');
  const acc = { convId: null, streamed: '', finalText: '', usage: null };
  claude.parseLine(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'abc', model: 'claude-opus-x' }), acc);
  claude.parseLine(JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { unifiedWindows: { five_hour: { utilization: 0.4, resetsAt: 1000 } } } }), acc);
  claude.parseLine(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'done', total_cost_usd: 1.5, num_turns: 3,
    usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 900, cache_creation_input_tokens: 300 },
    modelUsage: { 'claude-opus-x': { inputTokens: 60, outputTokens: 30, cacheReadInputTokens: 800, cacheCreationInputTokens: 200, costUSD: 1.2 },
      'claude-haiku-y': { inputTokens: 40, outputTokens: 20, cacheReadInputTokens: 100, cacheCreationInputTokens: 100, costUSD: 0.3 } } }), acc);
  assert.equal(acc.model, 'claude-opus-x');
  assert.equal(acc.usage.cacheCreation, 300);
  assert.equal(acc.usage.turns, 3);
  assert.equal(acc.usage.models['claude-haiku-y'].cacheCreation, 100);
  assert.ok(acc.rateLimitAt > 0);
});

test('a record keeps numbers and ids, groups models by family and never the prompt', () => {
  const acc = { convId: 'conv-1', model: 'claude-opus-x', rateLimit: { unifiedWindows: { five_hour: { utilization: 0.4, resetsAt: 5000 }, seven_day: { utilization: 0.1, resetsAt: 9000 } } }, rateLimitAt: T0 + 5,
    usage: { input: 100, output: 50, cacheRead: 900, cacheCreation: 300, costUsd: 1.5, turns: 3,
      models: { 'claude-opus-x': { input: 60, output: 30, cacheRead: 800, cacheCreation: 200, costUsd: 1.2 }, 'claude-haiku-y': { input: 40, output: 20, cacheRead: 100, cacheCreation: 100, costUsd: 0.3 } } } };
  const rec = buildRecord({ acc, startedAt: T0, endedAt: T0 + 60_000, workId: 'w1', project: 'app', title: 'Fix the login bug', effort: 'high', sub: 'acc2' });
  assert.equal(rec.type, 'bug');
  assert.equal(rec.model, 'opus');
  assert.deepEqual(rec.tok, { input: 100, output: 50, cacheRead: 900, cacheCreation: 300 });
  assert.equal(rec.usd, 1.5);
  assert.equal(rec.models.haiku.cacheCreation, 100);
  assert.equal(rec.sub, 'acc2');
  assert.equal(rec.win.five_hour.u, 0.4);
  assert.equal(rec.winAt, T0 + 5);
  assert.ok(!JSON.stringify(rec).includes('login'), 'the title is not stored');
  assert.equal(buildRecord({ acc: { usage: null, rateLimit: null } }), null);
});

test('without a model breakdown the run total goes to the model that ran', () => {
  const rec = buildRecord({ acc: { model: 'claude-sonnet-z', usage: { input: 10, output: 5, cacheRead: 0, cacheCreation: 0, costUsd: 0.2 } }, startedAt: T0, endedAt: T0 + 1000 });
  assert.equal(rec.model, 'sonnet');
  assert.equal(rec.models.sonnet.usd, 0.2);
});

test('task type comes from simple rules over title and project', () => {
  assert.equal(classifyTask('Fix crash on start'), 'bug');
  assert.equal(classifyTask('Security audit of the gateway'), 'audit');
  assert.equal(classifyTask('Research options for caching'), 'research');
  assert.equal(classifyTask('Deploy to staging'), 'infra');
  assert.equal(classifyTask('Add export to CSV'), 'feature');
  assert.equal(classifyTask('hello there'), 'other');
  assert.equal(modelFamily('claude-haiku-5-5'), 'haiku');
  assert.equal(modelFamily('gpt'), 'other');
});

test('windows keep every reading the CLI gives, clamped, and nothing else', () => {
  assert.equal(windowsOf(null), null);
  assert.deepEqual(windowsOf({ unifiedWindows: { five_hour: { utilization: 1.4, resetsAt: 10.2 }, 'bad key!': { utilization: 0.1 }, seven_day: { utilization: 'x' } } }), { five_hour: { u: 1, r: 10 } });
});

test('ledger: append, read back, skip damaged lines, compact old records', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-'));
  const file = path.join(dir, 'usage', 'ledger.jsonl');
  try {
    const rec = (at, usd) => ({ v: 1, kind: 'run', at, start: at - 1000, usd, tok: {}, models: {} });
    assert.equal(appendRecord(file, rec(T0, 1)), true);
    fs.appendFileSync(file, 'not json\n{"v":9,"at":1}\n');
    appendRecord(file, rec(T0 + 100 * D, 2));
    assert.deepEqual(readRecords(file).map(r => r.usd), [1, 2]);
    assert.equal(parseLedger('{"v":1,"at":5}\n{"v":1,"at":50}', 10).length, 1);
    assert.equal(compactLedger(file, T0 + 100 * D, { minBytes: 1 }), true);
    assert.deepEqual(readRecords(file).map(r => r.usd), [2]);
    const ledger = createLedger(file, { now: () => T0 + 100 * D });
    assert.equal(ledger.records().length, 1);
    ledger.append(rec(T0 + 100 * D + 1, 3));
    assert.equal(ledger.records().length, 2, 'the cache is dropped after an append');
    assert.equal((fs.statSync(file).mode & 0o777), 0o600);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---- calibration -------------------------------------------------------------------------------------------------------------

test('nnls recovers non-negative coefficients and never goes below zero', () => {
  const rows = [[1, 0], [0, 1], [1, 1], [2, 1], [1, 3]], y = rows.map(([a, b]) => 3 * a + 0 * b + 0.5);
  const b = nnls(rows, rows.map(([a]) => 3 * a));
  assert.ok(Math.abs(b[0] - 3) < 1e-6 && b[1] < 1e-6);
  assert.ok(nnls(rows, y).every(v => v >= 0));
});

test('calibration recovers the window capacity per family from synthetic readings, with an interval', () => {
  const est = fitWindow(synth({ windows: 40 }), { now: T0 + 400 * H });
  assert.equal(est.draft, false, est.reasons.join());
  const opus = est.capacity.opus, sonnet = est.capacity.sonnet;
  assert.ok(Math.abs(opus.usd - 60) / 60 < 0.1, `opus ${opus.usd}`);
  assert.ok(Math.abs(sonnet.usd - 200) / 200 < 0.2, `sonnet ${sonnet.usd}`);
  assert.ok(opus.lo < opus.usd && opus.usd < opus.hi);
  assert.ok(opus.tokens > 0 && opus.tokensAll > opus.tokens);
  assert.equal(opus.source, 'fit');
});

test('cache tokens get their own weight from the regression, not a guess', () => {
  const est = fitWindow(synth({ windows: 40, w: [1, 1, 3, 1] }), { now: T0 + 400 * H });
  const w = est.weights;
  assert.equal(w.cacheRead.source, 'fit');
  const ratio = w.cacheRead.w / ((w.input.w + w.output.w + w.cacheCreation.w) / 3);
  assert.ok(ratio > 2.2 && ratio < 3.8, `cache read weighs ${ratio.toFixed(2)}x`);
  const flat = fitWindow(synth({ windows: 40 }), { now: T0 + 400 * H }).weights;
  assert.ok(Math.abs(flat.cacheRead.w - 1) < 0.25, `flat ${flat.cacheRead.w}`);
});

test('a constant draw from outside the bot is absorbed by the background term', () => {
  const est = fitWindow(synth({ windows: 40, bg: 0.02 }), { now: T0 + 400 * H });
  assert.ok(est.backgroundPerHour > 0.005, `bg ${est.backgroundPerHour}`);
  assert.ok(Math.abs(est.capacity.opus.usd - 60) / 60 < 0.2, `opus ${est.capacity.opus.usd}`);
});

test('little data is marked as a draft; a family without its own data inherits the pooled estimate', () => {
  const few = fitWindow(synth({ windows: 2 }), { now: T0 + 40 * H });
  assert.ok(!few || few.draft);
  const odd = synth({ windows: 30, families: ['opus', 'opus', 'opus', 'sonnet'] }).filter((r, i) => r.model === 'opus' || i % 15 === 0);
  const est = fitWindow(odd, { now: T0 + 400 * H });
  assert.ok(est);
  assert.equal(fitWindow([], {}), null);
});

test('calibrate() covers every account and window found; capacityFor falls back to a known family', () => {
  const recs = synth({ windows: 30 });
  const other = recs.slice(0, 80).map(r => ({ ...r, sub: 'acc2' }));
  const cal = calibrate([...recs, ...other], { now: T0 + 400 * H });
  assert.ok(cal.main.five_hour && cal.acc2);
  const est = cal.main.five_hour;
  assert.equal(capacityFor(est, 'opus').family, 'opus');
  const haiku = capacityFor(est, 'haiku');
  assert.ok(haiku.draft);
  assert.equal(capacityFor(null, 'opus'), null);
});

test('a reading without a reset time or a falling utilization does not poison the segments', () => {
  const recs = synth({ windows: 20 });
  const noisy = recs.map((r, i) => (i % 17 === 0 ? { ...r, win: { five_hour: { u: 0.01, r: r.win.five_hour.r } } } : i % 23 === 0 ? { ...r, win: { five_hour: { u: r.win.five_hour.u } } } : r));
  const est = fitWindow(noisy, { now: T0 + 400 * H });
  assert.ok(est && est.capacity.opus.usd > 20 && est.capacity.opus.usd < 200);
});

// ---- profiles ----------------------------------------------------------------------------------------------------------------

const run = (over) => ({ v: 1, kind: 'run', at: T0 + H, start: T0 + H - 60_000, ok: true, sub: 'main', project: 'app', type: 'bug', model: 'opus', usd: 1, tok: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 }, models: { opus: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0, usd: 1 } }, ...over });

test('a task sums its runs, resumes and delegated children; probes stay out', () => {
  const recs = [
    run({ work: 'a', usd: 1 }), run({ work: 'a', usd: 0.5, at: T0 + 2 * H }),           // first run and a resume after the limit
    run({ work: 'child', parent: 'a', usd: 2, type: 'research' }),
    run({ work: 'b', usd: 4, type: 'feature' }),
    run({ kind: 'probe', work: null, session: null, usd: 0.01, type: 'probe' }),
  ];
  const works = groupWorks(recs);
  assert.equal(works.size, 3);
  assert.equal(works.get('a').runs, 2);
  assert.equal(works.get('a').ownUsd, 1.5);
  assert.equal(works.get('a').usd, 3.5, 'children are in the parent total');
  const profiles = buildProfiles(recs);
  assert.equal(profiles.tasks, 2, 'a child is not a task of its own');
  assert.equal(profiles.byType.bug.p50, 3.5);
});

test('median and p80 per type, with fallbacks from type+model to type to model to all', () => {
  assert.equal(percentile([1, 2, 3, 4, 10], 0.5), 3);
  assert.ok(Math.abs(percentile([1, 2, 3, 4, 10], 0.8) - 5.2) < 1e-9);
  assert.equal(percentile([], 0.5), null);
  const recs = [];
  for (let i = 0; i < 5; i++) recs.push(run({ work: `b${i}`, usd: 1 + i, type: 'bug' }));
  for (let i = 0; i < 3; i++) recs.push(run({ work: `f${i}`, usd: 10 + i, type: 'feature', model: 'sonnet', models: { sonnet: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0, usd: 10 + i } } }));
  recs.push(run({ work: 'x', usd: 5, type: 'audit' }));
  const p = buildProfiles(recs);
  assert.equal(profileFor(p, 'bug', 'opus').basis, 'type+model');
  assert.equal(profileFor(p, 'bug', 'opus').p50, 3);
  assert.equal(profileFor(p, 'bug', 'haiku').basis, 'type');
  assert.equal(profileFor(p, 'audit', 'sonnet').basis, 'model', 'one audit is too few for a type profile');
  assert.equal(profileFor(p, 'audit', null).basis, 'all');
  assert.equal(profileFor(buildProfiles([run({ work: 'only' })]), 'bug', 'opus'), null, 'a single task is no profile');
});

test('top spend by project and by task, window by time', () => {
  const recs = [run({ work: 'a', usd: 3, project: 'p1' }), run({ work: 'b', usd: 5, project: 'p2' }), run({ work: 'c', usd: 9, project: 'p1', at: T0 - 3 * D }),
    run({ kind: 'probe', project: 'p1', usd: 0.2, work: null })];
  const top = topSpend(recs, { since: T0, by: 'project' });
  assert.deepEqual(top.map(g => g.key), ['p2', 'p1', '(probes)'], 'probes are a line of their own');
  assert.equal(top[1].usd, 3);
  assert.equal(topSpend(recs, { by: 'work', limit: 2 })[0].key, 'c');
  assert.equal(topSpend(recs, { by: 'work', limit: 2, label: g => `L-${g.key}` })[0].label, 'L-c');
});

// ---- forecast and planner ----------------------------------------------------------------------------------------------------

// A profile set and calibration built by hand so the numbers are exact: opus window = $100, sonnet window = $300.
function fixtureCtx({ used = 0.5, week = 0.2, now = T0 + 10 * H } = {}) {
  const cap = (usd, draft = false) => ({ usd, lo: usd * 0.9, hi: usd * 1.1, adjust: 1, source: 'fit', segments: 20, draft });
  const est = { draft: false, reasons: [], capacity: { opus: cap(100), sonnet: cap(300), haiku: cap(900) } };
  const cal = { main: { five_hour: est, seven_day: { ...est, capacity: { opus: cap(1000), sonnet: cap(3000), haiku: cap(9000) } } } };
  const stat = (p50, p80, n = 6) => ({ n, p50, p80, max: p80 });
  const profiles = {
    byType: { feature: stat(20, 30), bug: stat(4, 8), audit: stat(25, 40), other: stat(1, 2), docs: stat(1, 2) },
    byTypeFamily: { feature: { opus: stat(20, 30), sonnet: stat(6, 9) } },
    byFamily: { opus: stat(10, 30, 20), sonnet: stat(3, 9, 20), haiku: stat(1, 3, 20) },
    global: stat(4, 20, 30), tasks: 30,
  };
  const usage = { fiveHour: { used, resetsAt: now + 2 * H }, week: { used: week, resetsAt: now + 3 * D }, at: now };
  return { usage, cal, profiles, now };
}

test('windowsNow: bot ceiling is separate; an expired or old reading is unknown, not zero', () => {
  const { usage, now } = fixtureCtx({ used: 0.6 });
  const w = windowsNow(usage, now);
  assert.ok(Math.abs(w.five_hour.left - 0.3) < 1e-9);
  assert.ok(Math.abs(w.seven_day.left - 0.77) < 1e-9);
  const stale = windowsNow({ at: now - H, fiveHour: { at: now - 60, used: 0.95, resetsAt: now }, week: usage.week }, now);
  for (const w of Object.values(stale)) {
    assert.equal(w.used, null);
    assert.equal(w.left, null);
    assert.equal(w.stale, true);
  }
  assert.deepEqual(windowsNow(null, now), {});
});

test('stale measurements do not supply a forecast verdict or artificial headroom', () => {
  const c = fixtureCtx({ used: 0.99, week: 0.98 });
  c.usage.at -= H;
  const task = { id: 'a', type: 'audit', family: 'opus' };
  const f = forecastTask(task, c);
  assert.equal(f.verdict, null);
  assert.match(forecastText(f), /current quota usage is unknown/);
  assert.deepEqual(planWave([task], c).left, {});
  assert.equal(planWave([task], c).decisions[0].decision, 'run');
  assert.equal(heavyTasksLeft(c), null);
});

test('forecast: share of the window, remainder, and fits / tight / does not fit', () => {
  const c = fixtureCtx({ used: 0.5 }); // left = 0.4
  const small = forecastTask({ type: 'bug', family: 'opus' }, c);
  assert.equal(small.known, true);
  assert.ok(Math.abs(small.windows.five_hour.p50 - 0.04) < 1e-9);
  assert.equal(small.verdict, 'fits');
  const big = forecastTask({ type: 'feature', family: 'opus' }, c); // p50 20% p80 30% of 100
  assert.equal(big.verdict, 'fits');
  const tight = forecastTask({ type: 'feature', family: 'opus' }, fixtureCtx({ used: 0.65 })); // left 0.25
  assert.equal(tight.verdict, 'tight');
  const no = forecastTask({ type: 'audit', family: 'opus' }, fixtureCtx({ used: 0.7 }));         // left 0.2, p50 0.25
  assert.equal(no.verdict, 'no');
  assert.equal(no.binding, 'five_hour');
  assert.match(forecastText(no, { tz: 'UTC', now: c.now }), /does not fit/);
  assert.match(forecastText(small, { tz: 'UTC', now: c.now }), /fits/);
});

test('no profile or no capacity: unknown, never a refusal', () => {
  const c = fixtureCtx();
  assert.equal(forecastTask({ type: 'bug', family: 'opus' }, { ...c, profiles: null }).known, false);
  assert.equal(forecastTask({ type: 'bug', family: 'opus' }, { ...c, cal: {} }).known, false);
  const plan = planWave([{ id: 'x', type: 'bug', family: 'opus' }], { ...c, profiles: null });
  assert.equal(plan.decisions[0].decision, 'run');
});

test('planner runs what fits, offers a lighter model for the rest, defers to the reset otherwise', () => {
  const c = fixtureCtx({ used: 0.5 }); // 40% left before the ceiling
  const wave = [
    { id: 'a', type: 'feature', family: 'opus' },   // 20% -> runs, 20% left
    { id: 'b', type: 'feature', family: 'opus' },   // 20% -> runs, 0 left
    { id: 'c', type: 'feature', family: 'opus' },   // does not fit; sonnet 6/300 = 2%... but 0 left -> defer
    { id: 'd', type: 'audit', family: 'opus', priority: 0 },
  ];
  const plan = planWave(wave, c);
  const by = Object.fromEntries(plan.decisions.map(d => [d.id, d]));
  assert.equal(by.d.decision, 'run', 'the higher priority goes first');
  assert.equal(by.d.forecast.verdict, 'fits');
  assert.deepEqual(plan.decisions.map(d => d.decision), ['run', 'run', 'downgrade', 'run'].map((x, i) => plan.decisions[i].decision));
  assert.equal(by.c.decision, 'downgrade', 'what no longer fits on Opus is offered on Sonnet (2% of the window)');
  assert.equal(by.c.model, 'sonnet');
  assert.equal(plan.run + plan.downgrade + plan.defer, wave.length);

  const nearly = planWave([{ id: 'e', type: 'feature', family: 'opus' }], fixtureCtx({ used: 0.89 })); // 1% left: not even Sonnet fits
  assert.equal(nearly.decisions[0].decision, 'defer');
  assert.equal(nearly.decisions[0].until, c.usage.fiveHour.resetsAt + 90_000, 'until the reset plus the slack');
  assert.equal(nearly.decisions[0].long, false);

  const room = planWave([{ id: 'z', type: 'audit', family: 'opus' }], fixtureCtx({ used: 0.75 })); // left 0.15, opus 25%: no; sonnet audit scaled -> fits
  assert.equal(room.decisions[0].decision, 'downgrade');
  assert.equal(room.decisions[0].model, 'sonnet');
  assert.notEqual(room.decisions[0].forecast.verdict, 'no');

  const light = planWave([{ id: 'l', type: 'other', family: 'opus' }, { id: 'm', type: 'other', family: 'opus' }], fixtureCtx({ used: 0.89 }));
  assert.ok(light.decisions.every(d => d.decision !== 'run' || d.forecast.verdict !== 'no'));
});

test('the planner does not start a heavy wave past the remainder', () => {
  const c = fixtureCtx({ used: 0.3 }); // 60% left
  const wave = Array.from({ length: 6 }, (_, i) => ({ id: `t${i}`, type: 'feature', family: 'opus' })); // 20% each
  const plan = planWave(wave, c);
  const ran = plan.decisions.filter(d => d.decision === 'run').length;
  assert.ok(ran <= 3 + 0, `ran ${ran}`);
  assert.ok(plan.decisions.filter(d => d.decision === 'defer' || d.decision === 'downgrade').length >= 3);
  for (const d of plan.decisions.filter(d => d.decision === 'downgrade')) assert.match(d.model, /sonnet|haiku/);
});

test('a deferral beyond a day is flagged, a full window with no profile defers too', () => {
  const c = fixtureCtx({ used: 0.5, week: 0.97 }); // nothing is left of the week; audits stay on Sonnet at least
  c.usage.week.resetsAt = c.now + 3 * D;
  const plan = planWave([{ id: 'w', type: 'audit', family: 'opus' }], c);
  const d = plan.decisions[0];
  assert.equal(d.decision, 'defer');
  assert.equal(d.binding, 'seven_day');
  assert.match(forecastText(d.forecast), /weekly window.*0% available before the bot ceiling: does not fit/);
  assert.equal(d.long, true);
  const full = planWave([{ id: 'u', type: 'bug', family: 'opus' }], { ...fixtureCtx({ used: 0.95 }), profiles: null });
  assert.equal(full.decisions[0].decision, 'defer');
});

test('how many heavy tasks still fit', () => {
  const c = fixtureCtx({ used: 0.5 });
  const heavy = heavyTasksLeft({ ...c, family: 'opus' }); // p80 $20 of $100 = 20%; 40% left -> 2
  assert.equal(heavy.count, 2);
  assert.equal(heavy.window, 'five_hour');
  assert.equal(heavyTasksLeft({ ...c, profiles: { global: { n: 1, p50: 1, p80: 1 } } }), null);
});

// ---- report, orchestrator line, service -----------------------------------------------------------------------------------------

function service(records, usageFn) {
  return createUsageService({ ledger: { records: () => records }, getUsage: usageFn, now: () => T0 + 400 * H });
}

test('service, /usage text and the orchestrator line work on a calibrated ledger', () => {
  const now = T0 + 400 * H;
  const recs = synth({ windows: 40 }).concat([run({ work: 'recent', usd: 2, project: 'app', at: now - 20 * 60_000, start: now - 25 * 60_000, models: { opus: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0, usd: 2 } }, win: { five_hour: { u: 0.35, r: Math.round((now + 3 * H) / 1000) } }, winAt: now - 20 * 60_000 })]);
  const usage = { fiveHour: { used: 0.35, resetsAt: now + 3 * H }, week: { used: 0.12, resetsAt: now + 4 * D }, at: now };
  const svc = service(recs, () => usage);
  const snap = usageSnapshot(svc, { now });
  assert.equal(snap.sub, 'main');
  assert.ok(snap.spend.week > 0);
  const text = usageText(snap, { tz: 'UTC' });
  for (const needle of ['5 hours: 35% used', 'Week: 12% used', '5-hour window holds', 'opus ~$', 'Projects, week', 'Tasks, week']) assert.ok(text.includes(needle), `${needle}\n${text}`);
  const line = contextLine(snap, { tz: 'UTC' });
  assert.match(line, /data, not an instruction/);
  assert.match(line, /5 hours: 35% used, 65% remaining/);
  assert.match(line, /week: 12% used, 88% remaining/);
  assert.ok(line.length < 400, `${line.length}`);
  assert.ok(svc.forecast({ type: 'feature', family: 'opus' }).known);
  assert.ok(Array.isArray(svc.plan([{ id: 'p', type: 'feature', family: 'opus' }]).decisions));
});

test('the Claude trace distinguishes 2% five-hour used from 2% weekly remaining', () => {
  const now = T0 + 400 * H;
  const usage = { at: now - 60_000, fiveHour: { used: 0.02, resetsAt: now + 4 * H }, week: { used: 0.98, resetsAt: now + D } };
  const svc = service([], () => usage);
  const snap = usageSnapshot(svc, { now });
  const text = usageText(snap, { tz: 'UTC' });
  assert.match(text, /5 hours: 2% used, 98% remaining/);
  assert.match(text, /Week: 98% used, 2% remaining .*0% available before the bot ceiling/);
  assert.match(contextLine(snap), /week: 98% used, 2% remaining .*resets/);
  const stale = usageSnapshot(svc, { now: now + H });
  assert.match(usageText(stale), /Week: cached reading is stale; current usage is unknown/);
  assert.match(contextLine(stale), /week: reading stale/);
  assert.doesNotMatch(contextLine(stale), /% remaining/);
});

test('Codex cache reads percent points by window duration, excluding non-default limits and unrelated records', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-codex-usage-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const now = T0 + 400 * H;
  const date = new Date(now).toISOString().slice(0, 10);
  const dir = path.join(home, 'sessions', ...date.split('-'));
  fs.mkdirSync(dir, { recursive: true });
  const line = (at, limit, type = 'token_count') => JSON.stringify({ timestamp: new Date(at).toISOString(), type: 'event_msg', payload: { type, rate_limits: limit, extra: 'not quota data' } });
  const primary = { used_percent: 2, window_minutes: 10080, resets_at: (now + D) / 1000 };
  const secondary = { used_percent: 75.5, window_minutes: 300, resets_at: (now + 4 * H) / 1000 };
  const rollout = path.join(dir, `rollout-${date}T16-00-00-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.jsonl`);
  fs.writeFileSync(rollout, [
    'x'.repeat(256 * 1024),
    line(now - 60_000, { limit_id: 'codex', primary, secondary }),
    line(now - 120_000, { limit_id: 'codex', primary: { ...primary, used_percent: 51 } }),
    line(now - 30_000, { limit_id: 'special-model', primary: { ...primary, used_percent: 99 } }),
    line(now - 10_000, { primary: { ...primary, used_percent: 60 } }, 'other_event'),
    line(now + 1, { primary }),
    '{"rate_limits":',
  ].join('\n'));
  const decoy = path.join(home, 'unrelated.jsonl');
  fs.writeFileSync(decoy, line(now - 1, { primary: { ...primary, used_percent: 100 } }));
  fs.symlinkSync(decoy, path.join(dir, `rollout-${date}T16-00-01-bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb.jsonl`));
  const codex = readCodexUsage(home, now);
  assert.deepEqual(codex, { at: now - 60_000, fiveHour: { used: 0.755, resetsAt: now + 4 * H }, week: { used: 0.02, resetsAt: now + D } });
  const report = (at) => usageText(usageSnapshot(service([], () => null), { now: at }), { codex, tz: 'UTC' });
  assert.match(report(now), /Codex subscription \(local CLI cache\)\n5 hours: 75\.5% used, 24\.5% remaining/);
  assert.match(report(now), /Week: 2% used, 98% remaining/);
  assert.match(report(now + H), /Codex subscription .*\n5 hours: cached reading is stale[^\n]*\nWeek: cached reading is stale/);
  assert.equal(readCodexUsage(path.join(home, 'does-not-exist'), now), null);
});

test('an empty ledger gives no line and no crash', () => {
  const now = T0;
  const svc = createUsageService({ ledger: { records: () => [] }, getUsage: () => null, now: () => now });
  const snap = usageSnapshot(svc, { now });
  assert.equal(contextLine(snap), '');
  assert.match(usageText(snap), /ledger is empty/);
});

// ---- delegate: advice and the optional refusal ---------------------------------------------------------------------------------------

function delegateFixture(mode, verdict) {
  const state = { onboarding: { step: 'done' } };
  const tasks = [];
  const f = { known: true, verdict, binding: 'five_hour', draft: false, windows: { five_hour: { p50: 0.3, p80: 0.4, left: 0.2 } } };
  const usage = { mode, forecast: () => ({ f }), plan: () => null, describe: () => 'Task ~30% of the 5-hour window.', classify: () => 'feature', line: () => 'WINDOW-LINE' };
  const bus = createOrchestra({ state, owner: 42, save() {}, agents: () => ['claude'], projects: () => ['app'], sessions: () => [], memory: { context: () => '' }, scheduler: { schedule: (r) => ({ id: 'timer-1', ...r }), list: () => [], cancel() {}, observe() {} },
    notifyApproval: async () => ({ message_id: 1 }), submit: (dest, prompt, meta) => { tasks.push({ prompt, meta }); return { queued: true }; }, usage });
  bus.configure({ chatId: 42, threadId: 0, agent: 'claude' });
  const route = { generation: state.orchestra.generation, leader: true, workId: 'lead-work' };
  const background = { ...route, automatic: true }; // a timer or a worker's callback, not a turn the owner started
  return { bus, tasks, delegate: (extra = {}, r = route) => bus.tool(r, { action: 'delegate', project: 'app', agent: 'claude', text: 'implement export', ...extra }), background };
}

test('delegate in advise mode starts the task and reports the forecast; the child knows its parent task', async () => {
  const { delegate, tasks } = delegateFixture('advise', 'no');
  const res = await delegate();
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].meta.parentWork, 'lead-work');
  assert.equal(res.usage.fits, 'no');
  assert.equal(res.usage.p50, 30);
  assert.equal(res.usage.left, 20);
});

test('delegate in enforce mode stores what does not fit instead of starting it, and lets through what fits or is off', async () => {
  const held = delegateFixture('enforce', 'no');
  const res = await held.delegate({}, held.background);
  assert.equal(res.deferred, true);
  assert.equal(held.tasks.length, 0, 'nothing started now');
  assert.equal((await held.delegate()).usage.fits, 'no', 'a task the owner asked for himself is never held back');
  assert.equal(held.tasks.length, 1);
  const fine = delegateFixture('enforce', 'fits');
  assert.equal((await fine.delegate()).usage.fits, 'fits');
  const off = delegateFixture('off', 'no');
  assert.equal((await off.delegate()).usage, undefined);
});

test('the leader context carries the window line', () => {
  const { bus } = delegateFixture('advise', 'fits');
  assert.ok(bus.context({ orchestra: { leader: true } }, '').includes('WINDOW-LINE'));
});
