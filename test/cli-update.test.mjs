import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCliUpdater, installKind, newModels, LATEST_URL } from '../src/agents/cli-update.mjs';

const CHANGELOG = `# Changelog
## 2.1.3
- Fixed a thing on Claude Opus 9
## 2.1.2
- Added Claude Opus 9.1 (\`claude-opus-9-1\`), now the default
## 2.1.1
- Added Claude Sonnet 8 to the installed release
`;

// A native-install layout with shell scripts as the versioned binaries. `install <v>` switches the symlink.
function setup(t, { broken = false, prune = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-update-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const versions = path.join(root, 'share', 'claude', 'versions');
  fs.mkdirSync(versions, { recursive: true });
  const bin = path.join(root, 'claude');
  const write = (v, body) => fs.writeFileSync(path.join(versions, v), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  write('2.1.1', `if [ "$1" = install ]; then
    ${broken ? `printf '#!/bin/sh\\nexit 1\\n' > "${versions}/$2"` : `printf '#!/bin/sh\\necho "%s (Claude Code)"\\n' "$2" > "${versions}/$2"`}
    chmod +x "${versions}/$2"; ln -sfn "${versions}/$2" "${bin}"; ${prune ? `rm "${versions}/2.1.1"` : ':'}
  else echo "2.1.1 (Claude Code)"; fi`);
  fs.symlinkSync(path.join(versions, '2.1.1'), bin);
  const sent = [];
  let latest = '2.1.2', clock = 1000;
  const store = {};
  const updater = (extra = {}) => createCliUpdater({
    bin, store, env: { PATH: process.env.PATH }, log: () => {}, now: () => clock,
    fetchImpl: async url => ({ ok: true, text: async () => (url === LATEST_URL ? latest : CHANGELOG) }),
    notify: async m => sent.push(m), ...extra,
  });
  return { bin, versions, store, sent, updater, set: (v, at) => { latest = v; if (at !== undefined) clock = at; } };
}

test('only releases newer than the installed one announce models', () => {
  assert.deepEqual(newModels(CHANGELOG, '2.1.1', '2.1.3'), ['Claude Opus 9.1']);
  assert.deepEqual(newModels(CHANGELOG, '2.1.2', '2.1.3'), []);
});

test('unknown binaries are never run or updated', t => {
  const s = setup(t);
  assert.equal(installKind(s.bin), 'native');
  assert.equal(installKind(process.execPath), null);
});

test('a newer version is installed at start', async t => {
  const s = setup(t);
  assert.equal((await s.updater().apply()).status, 'updated');
  assert.equal(fs.readlinkSync(s.bin), path.join(s.versions, '2.1.2'));
  assert.equal(s.store.pending, null);
});

test('a version that does not start is rolled back and not retried', async t => {
  const s = setup(t, { broken: true, prune: true });
  const u = s.updater();
  assert.equal((await u.apply()).status, 'rolled-back');
  assert.equal(fs.readlinkSync(s.bin), path.join(s.versions, '2.1.1'));
  assert.ok(fs.existsSync(s.bin), 'previous binary restored after the installer pruned it');
  assert.equal((await u.apply()).status, 'known-bad');
});

test('a failed download is retried on the next start, not marked bad', async t => {
  const s = setup(t);
  const run = async (bin, args) => {
    if (args[0] === 'install') throw new Error('offline');
    return { stdout: '2.1.1 (Claude Code)\n' };
  };
  assert.equal((await s.updater({ run }).apply()).status, 'install-failed');
  assert.equal(s.store.failed, undefined);
  assert.equal(s.store.pending, null);
});

test('an update cut off by a restart is rolled back on the next start', async t => {
  const s = setup(t);
  const target = path.join(s.versions, '2.1.1');
  fs.writeFileSync(path.join(s.versions, '2.1.2'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  fs.rmSync(s.bin); fs.symlinkSync(path.join(s.versions, '2.1.2'), s.bin);
  s.store.pending = { from: '2.1.1', to: '2.1.2', target };
  assert.equal((await s.updater().apply()).status, 'rolled-back');
  assert.equal(fs.readlinkSync(s.bin), target);
});

test('one message for new models; none for the following releases', async t => {
  const s = setup(t);
  const u = s.updater();
  assert.equal((await u.check()).status, 'notified');
  s.set('2.1.3', 30 * 24 * 3600e3);
  assert.equal((await u.check()).status, 'quiet');
  assert.equal(s.sent.length, 1);
  assert.deepEqual(s.sent[0].models, ['Claude Opus 9.1']);
});

test('without new models the owner hears only after a week behind', async t => {
  const s = setup(t);
  const u = s.updater();
  s.store.models = ['Claude Opus 9.1'];
  assert.equal((await u.check()).status, 'quiet');
  s.set('2.1.3', 1000 + 8 * 24 * 3600e3);
  assert.equal((await u.check()).status, 'notified');
  assert.equal((await u.check()).status, 'quiet');
  assert.equal(s.sent.length, 1);
});

test('notify mode never installs; a failed delivery is retried', async t => {
  const s = setup(t);
  const u = s.updater({ install: false, notify: async () => { throw new Error('offline'); } });
  assert.equal((await u.apply()).status, 'disabled');
  assert.equal((await u.check()).status, 'notify-failed');
  assert.equal(s.store.lagNotified, undefined);
});
