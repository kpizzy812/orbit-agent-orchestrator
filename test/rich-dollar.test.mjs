import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { escapeRichDollars as esc } from '../src/bot/rich-dollar.mjs';
import { preparePost } from '../src/bot/telegram-post.mjs';
import { foldReply } from '../src/bot/reply-view.mjs';

const skip = process.platform === 'win32' && 'fake CLI needs a shebang';
// The owner's case: "roughly +$134, after interest about +$89", in Russian.
const sums = '\u043f\u0440\u0438\u043c\u0435\u0440\u043d\u043e +$134, \u043f\u043e\u0441\u043b\u0435 \u043f\u0440\u043e\u0446\u0435\u043d\u0442\u043e\u0432 \u043e\u043a\u043e\u043b\u043e +$89';
const escaped = sums.replaceAll('$', '\\$');

test('money is escaped wherever it is read as text', () => {
  assert.equal(esc(sums), escaped);
  assert.equal(esc('**+$134** and *$89*'), '**+\\$134** and *\\$89*');
  assert.equal(esc('| fee | sum |\n|---|---|\n| $5 | $7 |'), '| fee | sum |\n|---|---|\n| \\$5 | \\$7 |');
  assert.equal(esc('- $1 a day\n- $30 a month\n\n  and $365 a year'), '- \\$1 a day\n- \\$30 a month\n\n  and \\$365 a year');
  assert.equal(esc('~$838, then $5 000'), '~\\$838, then \\$5 000');
  assert.equal(esc('costs $5'), 'costs \\$5');
  assert.equal(esc('a $$5 and $$6 b'), 'a \\$\\$5 and \\$\\$6 b');
  assert.equal(esc('unclosed ` tick $5, $6'), 'unclosed ` tick \\$5, \\$6');
  assert.equal(esc('see https://example.com/?a=$b&c=$d'), 'see https://example.com/?a=\\$b&c=\\$d');
});

test('an escaped dollar is left alone, and escaping twice changes nothing', () => {
  assert.equal(esc('\\$5 and $6'), '\\$5 and \\$6');
  assert.equal(esc('\\\\$5'), '\\\\\\$5'); // a literal backslash, then a plain dollar
  assert.equal(esc(esc(sums)), escaped);
});

test('code, links, tags and block HTML keep their dollars', () => {
  for (const kept of [
    '`echo $PATH ${x}` and ``a ` $b$``',
    '```sh\necho $PATH ${x} $$\n```',
    '~~~\n$a $b\n~~~',
    '> ```\n> $a $b\n> ```',
    '- step\n\n  ```\n  $a $b\n  ```',
    'text\n\n    echo $a $b',
    '- item\n\n      $a $b',
    '<https://example.com/?a=$b&c=$d>',
    '<a href="https://example.com/$a/$b">x</a>',
    '<table><tr><td>$5</td><td>$6</td></tr></table>',
    '<blockquote>$5 and $6</blockquote>',
    '<code>$a$</code>',
  ]) assert.equal(esc(kept), kept, kept);
  assert.equal(esc('[$5 off](https://example.com/?x=$a&y=$b) for $6'), '[\\$5 off](https://example.com/?x=$a&y=$b) for \\$6');
  assert.equal(esc('```\n$a\n```\n$5 and `$b` or $6'), '```\n$a\n```\n\\$5 and `$b` or \\$6');
});

test('only an explicit formula block stays a formula', () => {
  for (const kept of ['$$\nE = mc^2\n$$', '$$E = mc^2$$', '```math\nx_$1\n```']) assert.equal(esc(kept), kept, kept);
  assert.equal(esc('$x^2$'), '\\$x^2\\$');
  assert.equal(esc('$$\nno end $5'), '\\$\\$\nno end \\$5');
});

test('the folded reply is escaped, its summary and the "Full reply" block included', () => {
  const body = `Saved $5 against $6 and \\$7 this month, the details are below.\n\n---\n\n${'A line about $9 spent.\n\n'.repeat(80)}`;
  const [sent] = foldReply(body).map(esc);
  assert.match(sent, /Saved \\\$5 against \\\$6 and \\\$7/);
  assert.match(sent, /<details><summary>Full reply<\/summary>/);
  assert.doesNotMatch(sent, /(?<!\\)\$/);
});

test('a Markdown post is escaped on the way out; the stored text and HTML posts are not', async () => {
  const sent = [];
  const send = async (method, body) => { sent.push(body.rich_message); return { message_id: 1 }; };
  const stored = await preparePost({ text: sums, format: 'markdown' }, { owner: 1, send });
  await preparePost({ text: '<p>$5 and $6</p>' }, { owner: 1, send });
  assert.equal(stored.text, sums);
  assert.equal(sent[0].markdown, escaped);
  assert.match(sent[1].html, /\$5 and \$6/);
  assert.doesNotMatch(sent[1].html, /\\/);
});

// The whole way through the bot: the rich message is escaped, the HTML fallback gets the text as the agent wrote it.
for (const refuse of [false, true]) {
  test(`agent reply with two sums: ${refuse ? 'the fallback has no backslashes' : 'the rich message is escaped'}`, { skip }, async t => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-usd-'));
    const dir = path.join(home, 'data'), cli = path.join(home, 'cli.mjs');
    for (const p of [dir, path.join(home, 'projects', 'app')]) fs.mkdirSync(p, { recursive: true });
    fs.writeFileSync(cli, `#!/usr/bin/env node
process.stdin.on('data', () => {});
await new Promise(r => { process.stdin.on('end', r); setTimeout(r, 500); });
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'c' }));
console.log(JSON.stringify({ type: 'result', is_error: false, result: ${JSON.stringify(sums)}, session_id: 'c' }));
`, { mode: 0o700 });
    fs.writeFileSync(path.join(home, 'admin.env'), '');
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ currentProject: 'app', currentAgent: 'claude', onboarding: { step: 'done' } }));
    const child = spawn(process.execPath, [path.resolve('src/bot/bot.mjs')], { cwd: home, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      env: { HOME: home, PATH: process.env.PATH, OWNER_ID: '123', PROJECTS_DIR: path.join(home, 'projects'), CLAUDE_BIN: cli, DEFAULT_AGENT: 'claude', ORBIT_LANG: 'en',
        AGY_WORKER_MODE: '1', AGY_ADMIN_MODE: '1', AGY_BOT_DATA_DIR: dir, AGY_ADMIN_ENV_FILE: path.join(home, 'admin.env'), ORBIT_CLI_UPDATE: 'off', ORBIT_UPDATE_CHECK: 'off' } });
    t.after(async () => {
      if (child.exitCode === null) await new Promise(resolve => { child.once('exit', resolve); child.kill(); });
      fs.rmSync(home, { recursive: true, force: true });
    });
    const rich = [], plain = []; let errors = '';
    child.stderr.on('data', c => { errors += c; });
    child.on('message', m => {
      if (m.type !== 'request') return;
      if (m.method === 'sendRichMessage') rich.push(m.payload.rich_message.markdown);
      if (m.method === 'sendMessage') plain.push(m.payload.text);
      const result = m.method === 'sendRichMessage' && refuse ? { ok: false, error_code: 400, description: 'Bad Request' } : { ok: true, result: { message_id: rich.length + plain.length + 1 } };
      child.send({ type: 'response', id: m.id, result });
    });
    child.send({ type: 'update', update: { message: { chat: { id: 123, type: 'private' }, from: { id: 123 }, text: 'how much', message_id: 1 } } });
    const got = () => (refuse ? plain : rich).find(text => text?.includes('134'));
    for (const end = Date.now() + 30_000; !got(); await delay(100)) assert.ok(Date.now() < end, `nothing arrived:\n${errors}`);
    assert.ok(got().includes(refuse ? sums : escaped), got());
    if (refuse) assert.doesNotMatch(got(), /\\\$/);
  });
}
