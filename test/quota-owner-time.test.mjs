import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_OWNER_TZ, formatOwnerReset, resolveOwnerTz, setDefaultOwnerTz } from '../src/quota-owner-time.mjs';
import { clockText, detectLimit, holdEntry, summaryText } from '../src/bot/limit-queue.mjs';
import { formatReset, parseResetAt, quotaAutoMessage, quotaMessage, recordQuotaPause } from '../src/bot/quota-pause.mjs';
import { createUsageService } from '../src/bot/usage-plan.mjs';
import { contextLine, forecastText, usageSnapshot, usageText } from '../src/bot/usage-report.mjs';

process.env.ORBIT_LANG = 'en';

const DEC_2140_UTC = Date.UTC(2026, 11, 17, 21, 40); // 17.12.26 21:40 UTC
const JUL_2140_UTC = Date.UTC(2026, 6, 17, 21, 40);  // 17.07.26 21:40 UTC (summer)

test('formatOwnerReset: 17.12.26 21:40 UTC -> 18.12 00:40 UTC+3 (default and explicit UTC+3)', () => {
  assert.equal(DEFAULT_OWNER_TZ, 'UTC+3');
  assert.equal(formatOwnerReset(DEC_2140_UTC, { env: {} }), '18.12 00:40 UTC+3');
  assert.equal(formatOwnerReset(DEC_2140_UTC, 'UTC+3'), '18.12 00:40 UTC+3');
  assert.equal(formatOwnerReset(DEC_2140_UTC, '+03:00'), '18.12 00:40 UTC+3');
  assert.equal(formatOwnerReset(DEC_2140_UTC, 'GMT+3'), '18.12 00:40 UTC+3');
  assert.equal(formatOwnerReset(DEC_2140_UTC, 'Europe/Moscow'), '18.12 00:40 UTC+3');
  // Year rollover
  assert.equal(formatOwnerReset(Date.UTC(2026, 11, 31, 21, 40), { env: {} }), '01.01 00:40 UTC+3');
});

test('formatOwnerReset: respects DST (summer vs winter) for IANA zones and keeps fixed offsets stable', () => {
  // Europe/Berlin: CET (UTC+1) in winter, CEST (UTC+2) in summer
  assert.equal(formatOwnerReset(DEC_2140_UTC, 'Europe/Berlin'), '17.12 22:40 UTC+1');
  assert.equal(formatOwnerReset(JUL_2140_UTC, 'Europe/Berlin'), '17.07 23:40 UTC+2');
  assert.equal(formatOwnerReset(Date.UTC(2026, 6, 17, 22, 40), 'Europe/Berlin'), '18.07 00:40 UTC+2');
  // Exact spring-forward boundary in Europe/Berlin (2026-03-29 01:00 UTC)
  assert.equal(formatOwnerReset(Date.UTC(2026, 2, 29, 0, 59), 'Europe/Berlin'), '29.03 01:59 UTC+1');
  assert.equal(formatOwnerReset(Date.UTC(2026, 2, 29, 1, 0), 'Europe/Berlin'), '29.03 03:00 UTC+2');
  // America/New_York: EST (UTC-5) in winter, EDT (UTC-4) in summer
  assert.equal(formatOwnerReset(DEC_2140_UTC, 'America/New_York'), '17.12 16:40 UTC-5');
  assert.equal(formatOwnerReset(JUL_2140_UTC, 'America/New_York'), '17.07 17:40 UTC-4');
  // Europe/London: GMT (UTC) in winter, BST (UTC+1) in summer
  assert.equal(formatOwnerReset(DEC_2140_UTC, 'Europe/London'), '17.12 21:40 UTC');
  assert.equal(formatOwnerReset(JUL_2140_UTC, 'Europe/London'), '17.07 22:40 UTC+1');
  // No DST in UTC+3 / Europe/Moscow
  assert.equal(formatOwnerReset(JUL_2140_UTC, 'UTC+3'), '18.07 00:40 UTC+3');
  assert.equal(formatOwnerReset(JUL_2140_UTC, 'Europe/Moscow'), '18.07 00:40 UTC+3');
  // Fractional offset
  assert.equal(formatOwnerReset(DEC_2140_UTC, 'Asia/Kolkata'), '18.12 03:10 UTC+5:30');
});

test('formatOwnerReset: unknown or invalid reset time returns null without throwing', () => {
  for (const bad of [null, undefined, NaN, 0, -1, -60_000, Infinity, -Infinity, '', '2026-12-17T21:40:00Z', {}, 1e20]) {
    assert.equal(formatOwnerReset(bad), null, `expected null for ${String(bad)}`);
  }
});

test('formatOwnerReset: configurable via QUOTA_DISPLAY_TZ / OWNER_TZ without changing other settings', () => {
  assert.equal(formatOwnerReset(DEC_2140_UTC, { env: { OWNER_TZ: 'Europe/Berlin' } }), '17.12 22:40 UTC+1');
  assert.equal(formatOwnerReset(DEC_2140_UTC, { env: { QUOTA_DISPLAY_TZ: 'America/New_York' } }), '17.12 16:40 UTC-5');
  assert.equal(formatOwnerReset(DEC_2140_UTC, { env: { QUOTA_DISPLAY_TZ: 'UTC+2', OWNER_TZ: 'America/New_York' } }), '17.12 23:40 UTC+2');
  // Invalid env values safely fall back to UTC+3
  assert.equal(formatOwnerReset(DEC_2140_UTC, { env: { QUOTA_DISPLAY_TZ: 'Mars/Base' } }), '18.12 00:40 UTC+3');
  assert.equal(formatOwnerReset(DEC_2140_UTC, { env: { OWNER_TZ: 'UTC+99' } }), '18.12 00:40 UTC+3');
  // Caller-supplied env does not inherit process-level default
  setDefaultOwnerTz('Europe/Berlin');
  try {
    assert.equal(resolveOwnerTz({ env: {} }), 'UTC+3');
    assert.equal(formatOwnerReset(DEC_2140_UTC, { env: {} }), '18.12 00:40 UTC+3');
  } finally {
    setDefaultOwnerTz(DEFAULT_OWNER_TZ);
  }
});

test('provider time parsing stays intact and summary/notifications format in owner time', () => {
  const now = Date.UTC(2026, 11, 17, 18, 0);
  const msg = "You've hit your 5-hour limit · resets 10:40pm (Europe/Berlin)";
  // Provider time parsing and deadline calculation are unchanged
  assert.equal(parseResetAt(msg, now), DEC_2140_UTC);
  const lim = detectLimit({ exitCode: 1, text: msg, now });
  assert.equal(lim.until, DEC_2140_UTC);

  // Summary shows owner date, time and zone (18.12 00:40 UTC+3)
  const state = {};
  holdEntry(state, { id: 1, jobKey: 'j1', chatId: 1, threadId: 0, projectKey: 'app', agentId: 'claude', prompt: 'x' },
    { convId: 'c1', until: lim.until, limitKind: 'five_hour', project: 'app', now });
  const sum = summaryText(state, 'UTC+3', now);
  assert.match(sum, /Claude limit \(5-hour\) until 18\.12 00:40 UTC\+3: 1 tasks on pause/);
  assert.doesNotMatch(sum, /Europe\/Berlin/);

  // Summary with unknown reset time does not throw or print 1970
  const unknownState = { limitQueue: { entries: { j1: { id: 'j1', status: 'waiting', limitKind: 'five_hour', until: null } } } };
  const unknownSum = summaryText(unknownState, 'UTC+3', now);
  assert.match(unknownSum, /reset time unknown/);
  assert.doesNotMatch(unknownSum, /01\.01|1970|null|Invalid/);

  // Quota pause and auto-resume notices show owner time and handle unknown reset
  const p = recordQuotaPause({}, { id: 1, chatId: 1, threadId: 0, jobKey: 'j1', projectKey: 'app', agentId: 'claude' },
    { convId: 'c1', project: 'app', until: DEC_2140_UTC, now });
  p.autoAt = DEC_2140_UTC + 60_000;
  assert.match(quotaMessage(p, 'UTC+3'), /Reset: 18\.12 00:40 UTC\+3\./);
  assert.match(quotaAutoMessage(p, 'UTC+3'), /scheduled for 18\.12 00:41 UTC\+3\./);
  assert.match(quotaAutoMessage({ ...p, autoAt: null }, 'UTC+3'), /reset time unknown/);
  assert.equal(formatReset(DEC_2140_UTC, Date.UTC(2026, 11, 17, 18, 40), 'UTC+3'), 'in 3h (until 18.12 00:40 UTC+3)');
  assert.equal(formatReset(null, now, 'UTC+3'), 'reset time unknown');

  // Usage report & clockText accept fixed offset UTC+3 cleanly
  assert.equal(clockText(DEC_2140_UTC, 'UTC+3', Date.UTC(2026, 11, 17, 21, 0)), '00:40');
  const svc = createUsageService({
    ledger: { records: () => [] },
    getUsage: () => ({ at: now, fiveHour: { used: 0.5, resetsAt: DEC_2140_UTC }, week: { used: 0.2, resetsAt: DEC_2140_UTC + 86_400_000 } }),
    now: () => now,
  });
  const snap = usageSnapshot(svc, { now, deferred: [{ id: 'd1', dest: { project: 'app' }, type: 'bug', wakeAt: DEC_2140_UTC + 60_000 }] });
  assert.match(usageText(snap, { tz: 'UTC+3' }), /resets 18\.12 00:40 UTC\+3/);
  assert.match(contextLine(snap, { tz: 'UTC+3' }), /resets 18\.12 00:40 UTC\+3/);
  const f = { known: true, verdict: 'fits', draft: false, windows: { five_hour: { p50: 0.1, p80: 0.2, left: 0.4 } }, wins: { five_hour: { resetsAt: DEC_2140_UTC } } };
  assert.match(forecastText(f, { tz: 'UTC+3', now }), /resets 18\.12 00:40 UTC\+3/);
});
