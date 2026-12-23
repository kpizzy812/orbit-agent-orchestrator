import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inScope, privateProjectNeedles, rulesFor, scan } from '../scripts/privacy-lint.mjs';

test('privacy lint covers distributable files but excludes local state and secrets', () => {
  for (const path of ['bot.mjs', 'scripts/ag', 'test/setup.test.mjs', 'rtc/worker.py',
    'tma/app.js', 'deploy/users.example.json', 'deploy/vast.env.example', '.env.example',
    'README.md', 'examples/sample.sh', 'docs/advanced.md']) assert.ok(inScope(path), path);
  for (const path of ['LICENSE', '.env', '.env.local', 'deploy/vast.env', 'scripts/.env',
    'test/.env.backup.md', 'test/secrets/key.txt', 'data/messages.md', 'docs/runtime/log.txt',
    'scripts/node_modules/pkg/index.js', 'deploy/users.json', 'test/key.pem', '.git/config']) {
    assert.ok(!inScope(path), path);
  }
});

test('privacy rules return categories without matching text, including in tests', () => {
  const handle = 'sample_author_78';
  const id = String(8_275_193_642);
  const secret = 'a4Xz_2B'.repeat(5);
  for (const [input, category] of [
    [`POST_CHANNEL=${handle}`, 'personal handle'],
    ['@' + handle, 'personal handle'], ['https://t.me/' + handle, 'personal handle'],
    [`OWNER_ID=${id}`, 'Telegram ID'], [`chat_id: -100${id}`, 'Telegram ID'],
    ['https://panel.' + 'sample-host' + '.net', 'private host'],
    ['HOST=console.' + 'sample-host' + '.ru', 'private host'],
    ['/root/' + 'projects/' + handle, 'private path'], ['/home/' + handle + '/app', 'private path'],
    ['ab9d'.repeat(8), 'voice ID'], [`voiceId: '${secret}'`, 'voice ID'],
    [`${id}:${secret}`, 'token'], ['gsk_' + secret, 'token'], [`API_KEY=${secret}`, 'token'],
    ['-----BEGIN ' + 'OPENSSH PRIVATE KEY-----', 'private key'],
  ]) {
    const result = rulesFor(input, 'test/sample.test.mjs');
    assert.ok(result.includes(category), category);
    assert.ok(result.every(value => !value.includes(input) && !value.includes(secret)));
  }
});

test('public references and synthetic fixtures are permitted', () => {
  for (const line of ['@BotFather @username', 'https://docs.github.com', 'https://api.telegram.org',
    'https://app.example.org', 'https://site.test', '@demo_channel', '-100' + '12345' + '67890',
    'a'.repeat(32), 'BOT_TOKEN=FAKE_' + 'X'.repeat(30), 'https://localhost:3000']) {
    assert.deepEqual(rulesFor(line, 'test/example.test.mjs'), []);
  }
});

test('a local names file feeds the private-name rule (whole words, comments ignored)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-names-'));
  const names = join(dir, 'names.txt');
  writeFileSync(names, '# local list\nAcme Quest  # a game\nxy\nsecret-client\n');
  const needles = privateProjectNeedles(join(dir, 'missing.json'), names);
  assert.deepEqual(needles, ['Acme Quest', 'secret-client']);
  assert.deepEqual(rulesFor('the acme quest backlog', 'docs/a.md', needles), ['private project']);
  assert.deepEqual(rulesFor('acme questions', 'docs/a.md', needles), []);
  assert.deepEqual(rulesFor('no names here', 'docs/a.md', needles), []);
  assert.deepEqual(privateProjectNeedles(join(dir, 'missing.json'), join(dir, 'none.txt')), []);
});

test('repository privacy lint', () => {
  const findings = scan();
  assert.equal(findings.length, 0, findings.join('\n'));
});
