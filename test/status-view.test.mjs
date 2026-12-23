import test from 'node:test';
import assert from 'node:assert/strict';
process.env.ORBIT_LANG = 'en';
const { humanDuration, prettyModel, visibleBranch, statusTitle, renderStatus, liveHeader } = await import('../src/bot/status-view.mjs');
const en = (fn) => fn;

test('durations are human readable', en(() => {
  assert.equal(humanDuration(7), '7 sec');
  assert.equal(humanDuration(1023), '17 min');
  assert.equal(humanDuration(3900), '1 h 05 min');
}));

test('model ids become readable names', () => {
  assert.equal(prettyModel('claude-opus-4-7'), 'Claude Opus 4.7');
  assert.equal(prettyModel('claude-sonnet-5-5-20260101'), 'Claude Sonnet 5.5');
  assert.equal(prettyModel('opus'), 'Claude Opus');
  assert.equal(prettyModel('gpt-x'), 'gpt-x');
});

test('auto branch ids and paths never reach the status', en(() => {
  assert.equal(visibleBranch('agy/topic-c16765de50629a47'), '');
  assert.equal(visibleBranch('orbit/topic-c16765de50629a47'), '');
  assert.equal(visibleBranch('detached abc1234'), '');
  assert.equal(visibleBranch('feature/ui'), 'feature/ui');
  const text = renderStatus({ title: 'Example', project: 'example-game', agentName: 'claude', model: 'Claude Opus 4.7', effort: 'high', elapsedSec: 1023, branch: 'agy/topic-c16765de50629a47', last: 'ok <b>' });
  assert.equal(text, '⏳ <b>Example</b>\n🏎 example-game · Claude Opus 4.7 · high · 17 min\n\n💬 ok &lt;b&gt;');
}));

test('title prefers the topic; long last words are cut; other agents keep their name', en(() => {
  assert.equal(statusTitle({ topicTitle: 'Topic', displayTitle: 'x' }), 'Topic');
  assert.equal(statusTitle({ displayTitle: 'a\n b' }), 'a b');
  const long = renderStatus({ title: 'T', project: 'p', model: 'm', elapsedSec: 1, last: 'z'.repeat(1000) });
  assert.ok(long.length < 500);
  assert.match(renderStatus({ title: 'T', project: 'p', agentName: 'codex', model: 'gpt-x', elapsedSec: 1 }), /Codex gpt-x/);
  assert.equal(liveHeader({ title: 'T', project: 'p', elapsedSec: 90 }), '⏳ T · p · 1 min');
}));
