import test from 'node:test';
import assert from 'node:assert/strict';
import { PART_LIMIT, recordBoot, recordOutcome, recordResume, restartReport, restartReportParts, safeProject } from '../src/bot/restart-report.mjs';

const T0 = new Date(2026, 11, 13, 3, 0).getTime();
const TG_LIMIT = 4096;
const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

// 50 entries over several restarts with every outcome and long (Unicode) project names.
function fullLog({ chat = 10, names = i => `/srv/c/${'project-𝒜'.repeat(8)}${i}` } = {}) {
  let log;
  const jobs = {};
  for (let boot = 0; boot < 3; boot++) {
    for (let i = 0; i < 50; i++) {
      const id = chat * 1000 + i + 1;
      const task = { id, chatId: chat, threadId: i % 4, projectKey: names(i) };
      if (boot === 0 && i >= 17) continue;
      if (boot === 1 && i >= 34) continue;
      if (boot === 2 && i < 34) continue;
      log = recordBoot(log, { [`j${id}`]: i % 5 === 4 ? { active: { id: 0, chatId: chat }, queued: [task] } : { active: task } }, T0 + boot * 100000 + i);
      if (i % 5 === 4) continue; // queued
      jobs[`j${id}`] = { active: task };
      if (i % 6 === 0) continue; // interrupted, still waiting (live)
      recordResume(log, task, i % 2 ? 'conversation' : 'restored', T0 + boot * 100000 + i + 5);
      const outcome = ['success', 'failed', 'stopped', null][i % 4];
      if (outcome) recordOutcome(log, task, outcome, T0 + boot * 100000 + i + 9);
      if (i % 3) delete jobs[`j${id}`]; // finished vs still running
    }
  }
  return { log, jobs };
}

test('reproduction: 50 long entries do not fit one safe message (the old report was 5.6k+ characters)', () => {
  const { log, jobs } = fullLog();
  assert.equal(Object.keys(log.entries).length, 50);
  assert.ok(restartReport(log, jobs, { now: T0 + 1e6 }).length > PART_LIMIT);
});

test('max log: every part fits, split on whole lines, with part markers and no lone surrogates', () => {
  const { log, jobs } = fullLog();
  const parts = restartReportParts(log, jobs, { now: T0 + 1e6 });
  assert.ok(parts.length > 1 && parts.length <= 5);
  for (const [i, part] of parts.entries()) {
    assert.ok(part.length <= PART_LIMIT && part.length < TG_LIMIT, `part ${i}: ${part.length}`);
    assert.doesNotMatch(part, lone);
    assert.match(part, new RegExp(`\\(part ${i + 1}/${parts.length}\\)$`));
  }
  // whole lines only: re-joining gives exactly one line per entry, none cut mid-line
  const body = parts.flatMap(p => p.split('\n')).filter(l => /^(▶️|⏳|🕓|⚠️|➖|✅|⏹|❌)/u.test(l));
  assert.equal(body.length, 50);
  for (const line of body) assert.doesNotMatch(line, /…$/);
});

test('no hidden loss: unresolved entries come first, every entry appears exactly once, counts are honest', () => {
  const { log, jobs } = fullLog();
  const parts = restartReportParts(log, jobs, { now: T0 + 1e6 });
  const lines = parts.flatMap(p => p.split('\n'));
  const entryLines = lines.filter(l => /^(▶️|⏳|🕓|⚠️|➖|✅|⏹|❌)/u.test(l));
  const icons = entryLines.map(l => l.match(/^(▶️|⏳|🕓|⚠️|➖|✅|⏹|❌)/u)[1]);
  const firstDone = icons.findIndex(i => ['✅', '⏹', '❌'].includes(i));
  const lastOpen = icons.findLastIndex(i => ['⏳', '🕓', '▶️', '⚠️'].includes(i));
  assert.ok(lastOpen < firstDone, 'unresolved before resolved');
  const summary = lines.find(l => l.startsWith('Entries:'));
  const open = icons.filter(i => ['⏳', '🕓', '▶️', '⚠️'].includes(i)).length;
  assert.match(summary, new RegExp(`^Entries: 50, need attention: ${open}\\.`));
  assert.match(parts.at(-1), /No automatic retries/);
  assert.equal(parts.filter(p => p.includes('No automatic retries')).length, 1);
});

test('hostile or oversized fields cannot break the limit; surrogate pairs are never cut', () => {
  const { log, jobs } = fullLog({ names: i => `x${'𝒜'.repeat(60)}${i}` });
  for (const e of Object.values(log.entries)) e.project = 'p'.repeat(5000) + '𝒜'; // tampered state
  for (const part of restartReportParts(log, jobs, { now: T0 + 1e6 })) {
    assert.ok(part.length < TG_LIMIT);
    assert.doesNotMatch(part, lone);
  }
  assert.equal(Array.from(safeProject('a' + '𝒜'.repeat(100))).length, 40);
  assert.doesNotMatch(safeProject('a' + '𝒜'.repeat(100)), lone);
});

test('isolation: a client chat gets only its own entries and counts; owner scope sees all', () => {
  const a = fullLog({ chat: 10, names: i => `alpha-${i}` });
  const b = fullLog({ chat: 20, names: i => `bravo-${i}` });
  const log = { boots: 3, entries: { ...a.log.entries, ...b.log.entries } };
  const jobs = { ...a.jobs, ...b.jobs };
  const mine = restartReportParts(log, jobs, { chatId: 10, now: T0 + 1e6 }).join('\n');
  assert.doesNotMatch(mine, /bravo/);
  assert.match(mine, /Entries: 50,/);
  const other = restartReportParts(log, jobs, { chatId: 20, now: T0 + 1e6 }).join('\n');
  assert.doesNotMatch(other, /alpha/);
  assert.match(restartReportParts(log, jobs, { now: T0 + 1e6 }).join('\n'), /Entries: 100,/);
  assert.deepEqual(restartReportParts(log, jobs, { chatId: 30, now: T0 }), ['No entries after the restart: there were no interrupted or waiting tasks.']);
});

test('empty and small logs stay a single unmarked message in the old format', () => {
  assert.deepEqual(restartReportParts(undefined, {}), ['No entries after the restart: there were no interrupted or waiting tasks.']);
  const log = recordBoot(undefined, { a: { active: { id: 1, chatId: 1, projectKey: 'p' } } }, T0);
  const parts = restartReportParts(log, { a: { active: { id: 1, chatId: 1 } } }, { now: T0 });
  assert.equal(parts.length, 1);
  assert.doesNotMatch(parts[0], /part|Entries:/);
  assert.match(parts[0], /⏳ p — interrupted, not resumed yet/);
});

test('/restart sends the parts sequentially to the same chat and never on a timer', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../src/bot/bot.mjs', import.meta.url), 'utf8');
  const a = src.indexOf("if (cmd === '/restart'"), b = src.indexOf("if (cmd === '/status')", a);
  const block = src.slice(a, b);
  assert.match(block, /for \(const part of restartReportParts/);
  assert.match(block, /await tgSend\(chatId, threadId, part\)/);
  assert.doesNotMatch(block, /setTimeout|setInterval/);
});
