import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { COPY_BLOCK_LIMIT, cutByLines, hasCopyBlock, splitCopyBlocks } from '../src/bot/copy-blocks.mjs';
import { renderCard, assess } from '../src/bot/proof-card.mjs';
import { withDetails } from '../src/bot/short-reply.mjs';

const CAPTION = 'Line one 🚀\n\n#orbit #ai <b> & "quotes" $5\n  indented';

test('text, two blocks, text: order and exact content', () => {
  const parts = splitCopyBlocks(`Before\n\n\`\`\`\n${CAPTION}\n\`\`\`\nBetween\n~~~copy\nsecond\n~~~\n\nAfter`);
  assert.deepEqual(parts, [
    { copy: false, text: 'Before' }, { copy: true, text: CAPTION }, { copy: false, text: 'Between' },
    { copy: true, text: 'second' }, { copy: false, text: 'After' },
  ]);
});

test('code with a language, unclosed and empty fences stay in the reply', () => {
  for (const md of ['Run:\n```bash\nnpm test\n```', 'a\n```\nnever closed', '```\n```', '````md\n```\ninner\n```\n````']) {
    assert.equal(hasCopyBlock(md), false, md);
    assert.deepEqual(splitCopyBlocks(md), [{ copy: false, text: md }]);
  }
  assert.deepEqual(splitCopyBlocks('- item\n  ```\n  a\n    b\n  ```')[1], { copy: true, text: 'a\n  b' });
});

test('a long block is cut by lines, nothing is lost', () => {
  const text = Array.from({ length: 500 }, (_, i) => `line ${i} 🚀 of the description`).join('\n');
  const parts = cutByLines(text);
  assert.ok(parts.length > 1 && parts.every((p) => p.length <= COPY_BLOCK_LIMIT));
  assert.equal(parts.join('\n'), text);
  const endless = `a${'🚀'.repeat(COPY_BLOCK_LIMIT)}`;
  assert.equal(cutByLines(endless).join(''), endless);
  assert.ok(cutByLines(endless).every((p) => p.isWellFormed()));
});

test('a block inside a folded reply: the fold is closed before it and opened after it', () => {
  const [head, block, tail] = splitCopyBlocks('Head\n\n<details><summary>More</summary>\n\nA\n\n```\nx\n```\n\nB\n\n</details>\n\n✅ done');
  assert.equal(head.text, 'Head\n\n<details><summary>More</summary>\n\nA\n\n</details>');
  assert.deepEqual(block, { copy: true, text: 'x' });
  assert.equal(tail.text, '<details><summary>More</summary>\n\nB\n\n</details>\n\n✅ done');
  assert.deepEqual(splitCopyBlocks('<details><summary>More</summary>\n\n```\nx\n```\n\n</details>'), [{ copy: true, text: 'x' }]);
});

test('a huge shortened reply keeps the language of a block it cuts', () => {
  const parts = withDetails('Head.', `\`\`\`bash\n${'echo 1\n'.repeat(3000)}\`\`\``);
  assert.ok(parts.length > 1 && !parts.some(hasCopyBlock));
});

test('the proof card does not fold a reply with a block to copy', () => {
  const verdict = assess({ run: { reported: true, commands: [] }, changes: { files: [{ path: 'a', added: 1, removed: 0 }], commits: [], lost: [], uncommitted: [] } });
  assert.equal(renderCard(verdict, { reply: 'Done.' }).folded, true);
  assert.equal(renderCard(verdict, { reply: 'Done.\n```\ncaption\n```' }).folded, false);
});

const skip = process.platform === 'win32' && 'fake CLI needs a shebang';
test('bot: a mixed reply arrives in order, blocks as <pre>, buttons on the last message', { skip }, async (t) => {
  const long = Array.from({ length: 300 }, (_, i) => `row ${i} of the long block`).join('\n');
  const answer = `Here is the caption:\n\n\`\`\`\n${CAPTION}\n\`\`\`\n\nAnd the list:\n\n\`\`\`copy\n${long}\n\`\`\``;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-copy-'));
  const dir = path.join(home, 'data'), cli = path.join(home, 'cli.mjs');
  for (const p of [dir, path.join(home, 'projects', 'app')]) fs.mkdirSync(p, { recursive: true });
  fs.writeFileSync(cli, `#!/usr/bin/env node
process.stdin.on('data', () => {});
await new Promise(r => { process.stdin.on('end', r); setTimeout(r, 500); });
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'c' }));
console.log(JSON.stringify({ type: 'result', is_error: false, result: ${JSON.stringify(answer)}, session_id: 'c' }));
`, { mode: 0o700 });
  fs.writeFileSync(path.join(home, 'admin.env'), '');
  // A task saved before a restart: it runs at start and answers the message it came with.
  const task = { id: 5, jobKey: 'topic:123:0', chatId: 123, threadId: 0, projectKey: 'app', agentId: 'claude', prompt: 'write a caption', replyToMsgId: 7 };
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ currentProject: 'app', currentAgent: 'claude', onboarding: { step: 'done' },
    jobs: { [task.jobKey]: { active: task, queued: [] } } }));
  const child = spawn(process.execPath, [path.resolve('src/bot/bot.mjs')], { cwd: home, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    env: { HOME: home, PATH: process.env.PATH, OWNER_ID: '123', PROJECTS_DIR: path.join(home, 'projects'), CLAUDE_BIN: cli, DEFAULT_AGENT: 'claude', ORBIT_LANG: 'en',
      AGY_WORKER_MODE: '1', AGY_ADMIN_MODE: '1', AGY_BOT_DATA_DIR: dir, AGY_ADMIN_ENV_FILE: path.join(home, 'admin.env'), ORBIT_CLI_UPDATE: 'off', ORBIT_UPDATE_CHECK: 'off' } });
  t.after(async () => {
    if (child.exitCode === null) await new Promise((resolve) => { child.once('exit', resolve); child.kill(); });
    fs.rmSync(home, { recursive: true, force: true });
  });
  const sent = []; let errors = '';
  child.stderr.on('data', (c) => { errors += c; });
  child.on('message', (m) => {
    if (m.type !== 'request') return;
    if (m.method === 'sendRichMessage' || m.method === 'sendMessage') sent.push(m.payload);
    child.send({ type: 'response', id: m.id, result: { ok: true, result: { message_id: sent.length + 1 } } });
  });
  const text = (m) => m.rich_message?.markdown ?? m.text ?? '';
  for (const end = Date.now() + 30_000; !sent.some((m) => /✅ app/.test(text(m))); await delay(100)) assert.ok(Date.now() < end, `nothing arrived:\n${errors}`);
  const reply = sent.slice(sent.findIndex((m) => /Here is the caption/.test(text(m))));
  assert.equal(reply[0].rich_message.markdown, 'Here is the caption:');
  assert.equal(reply[0].reply_parameters.message_id, 7);
  assert.equal(reply[1].parse_mode, 'HTML');
  assert.equal(reply[1].text, '<pre>Line one 🚀\n\n#orbit #ai &lt;b&gt; &amp; "quotes" $5\n  indented</pre>');
  assert.equal(reply[2].rich_message.markdown, 'And the list:');
  const pres = reply.slice(3, -1);
  assert.ok(pres.length >= 2 && pres.every((m) => m.parse_mode === 'HTML' && m.text.length <= 4096));
  assert.equal(pres.map((m) => m.text.replace(/^<pre>|<\/pre>$/g, '')).join('\n'), long);
  assert.match(text(reply.at(-1)), /✅ app/);
  assert.ok(reply.at(-1).reply_markup);
  assert.ok(reply.slice(0, -1).every((m) => !m.reply_markup));
  assert.ok(reply.slice(1).every((m) => !m.reply_parameters));
  assert.ok(reply.every((m) => !text(m).includes('```') && !text(m).includes('<details>')), 'the blocks do not make the reply long');
});
