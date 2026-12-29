import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { COPY_BLOCK_LIMIT, cutByLines, hasCopyBlock, splitCopyBlocks } from '../src/bot/copy-blocks.mjs';
import { renderCard, assess } from '../src/bot/proof-card.mjs';
import { foldReply } from '../src/bot/reply-view.mjs';
import { shortenReply, withDetails } from '../src/bot/short-reply.mjs';

const CAPTION = 'Line one 🚀\n\n#orbit #ai <b> & "quotes" $5\n  indented';

test('text, two blocks, text: order and exact content', () => {
  const parts = splitCopyBlocks(`Before\n\n\`\`\`\n${CAPTION}\n\`\`\`\nBetween\n~~~copy\nsecond\n~~~\n\nAfter`);
  assert.deepEqual(parts, [
    { copy: true, text: CAPTION, label: 'Before' }, { copy: true, text: 'second', label: 'Between' }, { copy: false, text: 'After' },
  ]);
});

test('code with a language, unclosed and empty fences stay in the reply', () => {
  for (const md of ['Run:\n```bash\nnpm test\n```', 'a\n```\nnever closed', '```\n```', '````md\n```\ninner\n```\n````']) {
    assert.equal(hasCopyBlock(md), false, md);
    assert.deepEqual(splitCopyBlocks(md), [{ copy: false, text: md }]);
  }
  assert.deepEqual(splitCopyBlocks('- item\n  ```\n  a\n    b\n  ```'), [{ copy: true, text: 'a\n  b', label: 'item' }]);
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

test('a block inside a folded part: the fold stays whole, the block follows it with its label', () => {
  assert.deepEqual(splitCopyBlocks('Head\n\n<details><summary>More</summary>\n\nA long enough story.\n\nLabel:\n\n```\nx\n```\n\nB\n\n</details>\n\n✅ done'), [
    { copy: false, text: 'Head\n\n<details><summary>More</summary>\n\nA long enough story.\n\nB\n\n</details>' },
    { copy: true, text: 'x', label: 'Label:' }, { copy: false, text: '✅ done' },
  ]);
  assert.deepEqual(splitCopyBlocks('<details><summary>More</summary>\n\nLabel:\n```\nx\n```\n\n</details>'), [{ copy: true, text: 'x', label: 'Label:' }]);
});

test('only a short line right before the block is its label', () => {
  const block = '```\nx\n```', long = `${'A long sentence about everything that was done. '.repeat(4).trim()}`;
  assert.deepEqual(splitCopyBlocks(`${long}\n\n${block}`), [{ copy: false, text: long }, { copy: true, text: 'x' }]);
  assert.deepEqual(splitCopyBlocks(`${long}\nCaption:\n${block}`), [{ copy: false, text: long }, { copy: true, text: 'x', label: 'Caption:' }]);
  assert.deepEqual(splitCopyBlocks(`a hard-wrapped paragraph goes on\nto its end\n\n${block}`)[0], { copy: false, text: 'a hard-wrapped paragraph goes on\nto its end' });
  for (const line of ['| a | b |', '> quote', '---', '</details>']) assert.equal(splitCopyBlocks(`${line}\n${block}`).find((p) => p.copy).label, undefined, line);
  // A heading of a group does not become a message of its own.
  assert.deepEqual(splitCopyBlocks(`${long}\n\n## English\n\nTitle:\n${block}\n\n## Russian\n\nTitle:\n${block}`).map((p) => p.label), [undefined, '## English\nTitle:', '## Russian\nTitle:']);
});

test('a line between the pairs is not a message, the content of a block is never reformatted', async () => {
  const item = '- **one**\n- two\n```\ncode\n```';
  const reply = `**Ready.**\n\nList:\n~~~copy\n${item}\n~~~\n\n---\n\nTitle:\n\`\`\`\nx\n\`\`\``;
  const pair = [{ copy: true, text: item, label: 'List:' }, { copy: true, text: 'x', label: 'Title:' }];
  assert.deepEqual(splitCopyBlocks(reply), [{ copy: false, text: '**Ready.**' }, ...pair]);
  assert.deepEqual(messages((await shortenReply(reply, { limit: 300 })).text), [{ copy: false, text: 'Ready.' }, ...pair]);
});

// The reply of 29 December, in English: an introduction, eight labelled blocks, a conclusion.
const LABELS = ['Russian, description for Instagram and TikTok:', 'Russian, pinned comment, one for all:', 'Russian Shorts, title:', 'Russian Shorts, description:',
  'English, description for Instagram and TikTok:', 'English, pinned comment:', 'English Shorts, title:', 'English Shorts, description:'];
const BLOCKS = LABELS.map((_, i) => `Text number ${i + 1} to publish, blade or bow?\n\n#tag${i + 1} #game`);
const INTRO = 'The files are already in the chat: a Russian and an English reel, a cover for each. Nobody has listened to the English one, do it before you publish.';
const END = `About the pause: I am against it. ${'A warm-up works only without gaps, one reel and then silence means starting over. '.repeat(6).trim()}\n\nSay yes, and I will start the next two reels, in both languages?`;
const fence = (text) => `\`\`\`copy\n${text}\n\`\`\``;
const EIGHT = [INTRO, ...LABELS.flatMap((label, i) => [label, fence(BLOCKS[i])]), END].join('\n\n');
const SAID = 'No pause, please: gaps kill the warm-up. Shall I start the next two reels?';
const pairs = LABELS.map((label, i) => ({ copy: true, text: BLOCKS[i], label }));
const messages = (out) => [out].flat().flatMap(splitCopyBlocks);

test('eight labelled blocks: introduction, pairs, conclusion, one fold', async () => {
  // The rewrite repeats every block, as the real one did.
  const repeats = `The files are in the chat.\n\n${BLOCKS.map(fence).join('\n\n')}\n\n${SAID}`;
  const asks = { repeats: async () => repeats, clean: async () => SAID, failed: async () => { throw new Error('limit'); }, none: null };
  for (const [name, ask] of Object.entries(asks)) for (const limit of [300, 500]) {
    const all = messages((await shortenReply(EIGHT, { limit, ask })).text), last = all.at(-1).text;
    assert.deepEqual(all.slice(0, -1), [{ copy: false, text: INTRO }, ...pairs], name);
    assert.equal(all.length, 10, name);
    assert.equal(last.match(/<details>/g).length, 1);
    assert.ok(!last.startsWith('<details>') && last.includes(END) && !LABELS.some((label) => last.includes(label)), name);
  }
});

test('one block, a block without a label, two blocks in a row: the same rule when the reply is shortened', async () => {
  const cases = [
    [`${INTRO}\n\nTitle:\n\n${fence('one')}\n\n${END}`, [{ copy: true, text: 'one', label: 'Title:' }]],
    [`${INTRO}\n\n${fence('one')}\n\n${END}`, [{ copy: true, text: 'one' }]],
    [`${INTRO}\n\n${fence('one')}\n\n${fence('two')}\n\n${END}`, [{ copy: true, text: 'one' }, { copy: true, text: 'two' }]],
  ];
  for (const [reply, blocks] of cases) {
    const all = messages((await shortenReply(reply, { limit: 300, ask: async () => SAID })).text);
    assert.deepEqual(all.slice(0, -1), [{ copy: false, text: INTRO }, ...blocks]);
    assert.ok(all.at(-1).text.startsWith(SAID) && all.at(-1).text.includes(END));
  }
});

test('blocks do not count towards the limit, and nothing is lost when both ends are long', async () => {
  const short = `Take these.\n\n${LABELS.map((label, i) => `${label}\n${fence(BLOCKS[i])}`).join('\n\n')}`;
  assert.deepEqual(messages((await shortenReply(short, { limit: 300, ask: () => assert.fail('not asked') })).text), [{ copy: false, text: 'Take these.' }, ...pairs]);
  const start = 'The first part tells one more thing about the night. '.repeat(12).trim();
  const all = messages((await shortenReply(`${start}\n\n${fence('one')}\n\n${END}`, { limit: 300 })).text);
  assert.equal(all.length, 3);
  const folds = all.filter((p) => p.text.includes('<details>'));
  assert.equal(folds.length, 1);
  assert.ok(folds[0].text.includes(start) && folds[0].text.includes(END));
});

test('a long reply of a worker with blocks: one fold, the pairs stay outside it', () => {
  const tech = Array.from({ length: 40 }, (_, i) => `Technical detail number ${i} of the work.`).join('\n');
  for (const text of [`${INTRO}\n\nTitle:\n${fence('one')}\n\nText:\n${fence('two')}\n\n---\n\n${tech}`, `${INTRO}\n\nTitle:\n${fence('one')}\n\nText:\n${fence('two')}\n\n${tech}`]) {
    const all = foldReply(text).flatMap(splitCopyBlocks);
    assert.deepEqual(all.slice(0, 3), [{ copy: false, text: INTRO }, { copy: true, text: 'one', label: 'Title:' }, { copy: true, text: 'two', label: 'Text:' }]);
    assert.equal(all.length, 4);
    assert.equal(all[3].text.match(/<details>/g).length, 1);
    assert.ok(all[3].text.includes('detail number 39'));
  }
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
  const answer = `Here is the caption:\n\n\`\`\`\n${CAPTION}\n\`\`\`\n\nAnd the list:\n\n\`\`\`copy\n${long}\n\`\`\`\n\n\`\`\`\nno label\n\`\`\``;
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
  assert.equal(reply[0].text, 'Here is the caption:\n<pre>Line one 🚀\n\n#orbit #ai &lt;b&gt; &amp; "quotes" $5\n  indented</pre>');
  assert.equal(reply[0].reply_parameters.message_id, 7);
  const pres = reply.slice(1, -2);
  assert.ok(reply.slice(0, -1).every((m) => m.parse_mode === 'HTML' && m.text.length <= 4096));
  assert.ok(pres.length >= 2 && pres[0].text.startsWith('And the list:\n<pre>') && pres.slice(1).every((m) => m.text.startsWith('<pre>')), 'the label stands once');
  assert.equal(pres.map((m) => m.text.replace(/^(?:And the list:\n)?<pre>|<\/pre>$/g, '')).join('\n'), long);
  assert.equal(reply.at(-2).text, '<pre>no label</pre>');
  assert.match(text(reply.at(-1)), /✅ app/);
  assert.ok(reply.at(-1).reply_markup);
  assert.ok(reply.slice(0, -1).every((m) => !m.reply_markup));
  assert.ok(reply.slice(1).every((m) => !m.reply_parameters));
  assert.ok(reply.every((m) => !text(m).includes('```') && !text(m).includes('<details>')), 'the blocks do not make the reply long');
});
