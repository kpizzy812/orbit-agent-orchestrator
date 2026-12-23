import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AUTO_TOPIC_BRANCH, BRIDGE_SERVER, HIDDEN_BRANCH, applyEnvAliases, bridgeServerName, defaultWorktreesRoot } from '../src/brand.mjs';
import { evaluate } from '../scripts/vast-browser-guard.mjs';
import { vastSystemPrompt } from '../src/vast/vast-prompt.mjs';

test('bridge MCP name is orbit; ORBIT_MCP_NAME restores the old one, junk is ignored', () => {
  assert.equal(BRIDGE_SERVER, 'orbit');
  assert.equal(bridgeServerName({}), 'orbit');
  assert.equal(bridgeServerName({ ORBIT_MCP_NAME: 'agy-bot' }), 'agy-bot');
  assert.equal(bridgeServerName({ ORBIT_MCP_NAME: 'bad name;rm' }), 'orbit');
});

test('Vast prompt names the bridge tools by the registered server name', () => {
  assert.match(vastSystemPrompt(), /mcp__orbit__cloud_contract/);
  assert.doesNotMatch(vastSystemPrompt(), /mcp__agy/);
  const legacy = vastSystemPrompt({ bridge: 'agy-bot' });
  assert.match(legacy, /mcp__agy-bot__cloud_contract/);
  assert.doesNotMatch(legacy, /mcp__orbit__/);
  assert.match(legacy, /mcp__orbit-toolkit__web_search/);
});

test('topic branches: new orbit/ prefix and legacy agy/ are both auto and hidden', () => {
  for (const b of ['orbit/topic-0123456789abcdef', 'agy/topic-0123456789abcdef']) {
    assert.ok(AUTO_TOPIC_BRANCH.test(b), b);
    assert.ok(HIDDEN_BRANCH.test(b), b);
  }
  assert.ok(!AUTO_TOPIC_BRANCH.test('orbit/rebrand-names'));
  assert.ok(!HIDDEN_BRANCH.test('feature/ui'));
});

test('worktrees root: env override, then the existing legacy folder, else orbit', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'brand-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const share = path.join(home, '.local', 'share');
  assert.equal(defaultWorktreesRoot({ HOME: home }), path.join(share, 'orbit', 'worktrees'));
  fs.mkdirSync(path.join(share, 'agy', 'worktrees'), { recursive: true });
  assert.equal(defaultWorktreesRoot({ HOME: home }), path.join(share, 'agy', 'worktrees'));
  fs.mkdirSync(path.join(share, 'orbit', 'worktrees'), { recursive: true });
  assert.equal(defaultWorktreesRoot({ HOME: home }), path.join(share, 'orbit', 'worktrees'));
  assert.equal(defaultWorktreesRoot({ HOME: home, AGY_WORKTREES_DIR: '/x' }), '/x');
  assert.equal(defaultWorktreesRoot({ HOME: home, AGY_WORKTREES_DIR: '/x', ORBIT_WORKTREES_DIR: '/y' }), '/y');
});

test('ORBIT_* operator settings win and move to the legacy AGY_* key; internal names stay untouched', () => {
  const env = { ORBIT_INVITER_ID: '7', AGY_INVITER_ID: '1', AGY_SYNC_EXCLUDE: 'a', ORBIT_LANG: 'en', ORBIT_FILE_TOKEN: 'x' };
  assert.equal(applyEnvAliases(env), env);
  assert.deepEqual(env, { AGY_INVITER_ID: '7', AGY_SYNC_EXCLUDE: 'a', ORBIT_LANG: 'en', ORBIT_FILE_TOKEN: 'x' });
});

test('browser guard accepts the new and the old browser tool prefix', () => {
  for (const p of ['mcp__orbit-browser__', 'mcp__agy-browser__']) {
    let r = evaluate({}, `${p}browser_navigate`, { url: 'https://example.com' }, 1000);
    r = evaluate(r.state, `${p}browser_navigate`, { url: 'https://example.com/' }, 2000);
    assert.equal(r.allow, false, p);
  }
});
