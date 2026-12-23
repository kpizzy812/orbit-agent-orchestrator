import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { safeHtml, safeHtmlBody } from '../src/bot/telegram-html.mjs';
import { telegramRefuses } from './fixtures/telegram-parser.mjs';
import { runtimeCatalog } from './ru/catalog.mjs';

test('valid markup is untouched, everything else becomes text', () => {
  const link = '<a href="https://example.com/?a=1&amp;b=2">x</a>';
  for (const ok of ['', 'plain & simple', '<b>a <i>b</i></b>', link, '<pre><code class="language-js">x &lt; y</code></pre>', '<blockquote expandable>q</blockquote>',
    '<span class="tg-spoiler">s</span>', '<tg-emoji emoji-id="5">x</tg-emoji>', '&lt;b&gt;']) assert.equal(safeHtml(ok), ok);
  assert.equal(safeHtml('/card rule <project|*> <text>'), '/card rule &lt;project|*> &lt;text&gt;');
  assert.equal(safeHtml('1 < 2 <b>and</b> 3 > 2'), '1 &lt; 2 <b>and</b> 3 > 2');
  assert.equal(safeHtml('<b>login <code></b>'), '<b>login &lt;code&gt;</b>', 'a placeholder that looks like a tag');
  assert.equal(safeHtml('</i>x<b>'), '&lt;/i&gt;x&lt;b&gt;');
  assert.equal(safeHtml('<script>x</script>'), '&lt;script&gt;x&lt;/script&gt;');
  assert.equal(safeHtml(undefined), undefined);
});

test('only HTML requests are changed: text, captions and media', () => {
  const plain = { text: 'a <b' };
  assert.equal(safeHtmlBody(plain), plain);
  assert.deepEqual(safeHtmlBody({ parse_mode: 'HTML', text: '<x>', chat_id: 1 }), { parse_mode: 'HTML', text: '&lt;x&gt;', chat_id: 1 });
  assert.equal(safeHtmlBody({ parse_mode: 'HTML', caption: '<x>' }).caption, '&lt;x&gt;');
  assert.equal(safeHtmlBody({ media: [{ parse_mode: 'HTML', caption: '<x>' }, { caption: '<x>' }] }).media.map(x => x.caption).join(), '&lt;x&gt;,<x>');
});

test('every text of the bot passes the gate in both languages', async () => {
  const texts = Object.entries(await runtimeCatalog()).flat().filter(x => typeof x === 'string' && x.includes('<'));
  assert.ok(texts.length > 50);
  for (const text of texts) assert.equal(telegramRefuses(safeHtml(text)), null, text);
});

test('a huge hostile text does not slow the gate down', () => {
  const at = performance.now();
  safeHtml('<b '.repeat(50_000));
  safeHtml('<b>'.repeat(20_000) + '</b>'.repeat(20_000));
  safeHtml(`<a ${'x '.repeat(50_000)}`);
  assert.ok(performance.now() - at < 2000);
});

test('the bot has one way to the Bot API for JSON calls, and the gate is on it', () => {
  const bot = fs.readFileSync(new URL('../src/bot/bot.mjs', import.meta.url), 'utf8');
  assert.match(bot, /async function tg\([^)]*\) \{\s*body = safeHtmlBody\(/);
});
