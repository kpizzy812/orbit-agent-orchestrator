import test from 'node:test';
import assert from 'node:assert/strict';
import { compareVersions, parseVersion, updateCheckConfig, fetchLatestRelease, createUpdateChecker, trimNotes, DEFAULT_UPDATE_REPO } from '../src/bot/update-check.mjs';

const rel = (tag, extra = {}) => async () => ({ ok: true, json: async () => ({ tag_name: tag, body: '## New\n- thing', html_url: `https://github.com/o/r/releases/tag/${tag}`, ...extra }) });

test('semver comparison', () => {
  assert.equal(compareVersions('1.3.0', '1.10.0'), -1);
  assert.equal(compareVersions('v2.0.0', '1.99.99'), 1);
  assert.equal(compareVersions('1.3.0', 'v1.3.0'), 0);
  assert.equal(compareVersions('1.4.0-rc.1', '1.4.0'), -1);
  assert.equal(compareVersions('1.4.0-rc.2', '1.4.0-rc.10'), -1);
  assert.equal(compareVersions('1.4.0-alpha', '1.4.0-1'), 1);
  assert.equal(compareVersions('latest', '1.0.0'), null);
  assert.equal(parseVersion('1.2'), null);
});

test('config: env switch and repo validation', () => {
  assert.deepEqual(updateCheckConfig({}), { enabled: true, repo: DEFAULT_UPDATE_REPO });
  for (const v of ['off', 'OFF', '0', 'false', 'no']) assert.equal(updateCheckConfig({ ORBIT_UPDATE_CHECK: v }).enabled, false);
  assert.equal(updateCheckConfig({ ORBIT_UPDATE_REPO: 'me/fork' }).repo, 'me/fork');
  assert.equal(updateCheckConfig({ ORBIT_UPDATE_REPO: 'https://evil/x' }).repo, DEFAULT_UPDATE_REPO);
});

test('network errors, rate limits and bad payloads are skipped quietly', async () => {
  const repo = 'o/r';
  assert.equal(await fetchLatestRelease({ repo, fetchImpl: async () => { throw new Error('offline'); } }), null);
  assert.equal(await fetchLatestRelease({ repo, fetchImpl: async () => ({ ok: false, status: 403 }) }), null);
  assert.equal(await fetchLatestRelease({ repo, fetchImpl: async () => ({ ok: true, json: async () => { throw new Error('bad json'); } }) }), null);
  assert.equal(await fetchLatestRelease({ repo, fetchImpl: rel('nightly') }), null);
  assert.equal(await fetchLatestRelease({ repo, fetchImpl: rel('v1.5.0', { prerelease: true }) }), null);
  assert.equal(await fetchLatestRelease({ repo: 'bad repo', fetchImpl: rel('v1.5.0') }), null);
  assert.equal((await fetchLatestRelease({ repo, fetchImpl: rel('v1.5.0') })).version, '1.5.0');
});

test('request carries no installation data', async () => {
  let seen;
  await fetchLatestRelease({ repo: 'o/r', fetchImpl: async (url, init) => { seen = { url, init }; return { ok: false }; } });
  assert.equal(seen.url, 'https://api.github.com/repos/o/r/releases/latest');
  assert.deepEqual(Object.keys(seen.init.headers).sort(), ['accept', 'user-agent', 'x-github-api-version']);
  assert.equal(seen.init.body, undefined);
});

function setup(over = {}) {
  const store = {}, sent = [];
  const c = createUpdateChecker({ current: '1.3.0', repo: 'o/r', store, notify: async (r) => { sent.push(r.version); }, fetchImpl: rel('v1.4.0'), ...over });
  return { c, store, sent };
}

test('notifies once per version, again for a newer one', async () => {
  const s = setup();
  assert.equal((await s.c.check()).status, 'notified');
  assert.equal((await s.c.check()).status, 'already-notified');
  assert.deepEqual(s.sent, ['1.4.0']);
  assert.equal(s.store.notified, '1.4.0');
  const c2 = createUpdateChecker({ current: '1.3.0', repo: 'o/r', store: s.store, notify: async (r) => s.sent.push(r.version), fetchImpl: rel('v1.5.0') });
  assert.equal((await c2.check()).status, 'notified');
  assert.deepEqual(s.sent, ['1.4.0', '1.5.0']);
});

test('no notification when up to date or ahead; banner cleared', async () => {
  const s = setup({ current: '1.4.0' });
  assert.equal((await s.c.check()).status, 'current');
  assert.equal(s.sent.length, 0);
  assert.equal(s.c.banner(), null);
  const ahead = setup({ current: '2.0.0' });
  assert.equal((await ahead.c.check()).status, 'current');
});

test('banner shows while an update is pending, even after notification', async () => {
  const s = setup();
  await s.c.check();
  assert.equal(s.c.banner().version, '1.4.0');
});

test('failed delivery is retried and does not mark the version', async () => {
  let fail = true; const sent = [];
  const s = setup({ notify: async (r) => { if (fail) throw new Error('tg down'); sent.push(r.version); } });
  assert.equal((await s.c.check()).status, 'notify-failed');
  assert.equal(s.store.notified, undefined);
  fail = false;
  assert.equal((await s.c.check()).status, 'notified');
  assert.deepEqual(sent, ['1.4.0']);
});

test('network failure leaves state alone; disabled does nothing', async () => {
  const s = setup({ fetchImpl: async () => { throw new Error('x'); } });
  assert.equal((await s.c.check()).status, 'skipped');
  assert.deepEqual(s.store, {});
  let calls = 0;
  const off = setup({ enabled: false, fetchImpl: async () => { calls++; return { ok: false }; } });
  assert.equal((await off.c.check()).status, 'disabled');
  off.c.start();
  assert.equal(calls, 0);
  assert.equal(off.c.banner(), null);
});

test('start() checks immediately and schedules a daily repeat', async () => {
  let interval, fired = 0;
  const s = setup({ notify: async () => { fired++; }, setTimer: (fn, ms) => { interval = ms; return { unref() {} }; } });
  s.c.start();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(fired, 1);
  assert.equal(interval, 24 * 3600e3);
});

test('release notes are trimmed', () => {
  assert.equal(trimNotes('## A\n\n\n\n- b'), 'A\n\n- b');
  assert.ok(trimNotes('x\n'.repeat(2000)).length <= 901);
});
