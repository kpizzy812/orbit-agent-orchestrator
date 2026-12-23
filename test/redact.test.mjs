import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createSecretMask, redact } from '../src/redact.mjs';
import { safeReason } from '../src/orchestra/orchestra-approvals.mjs';

const body = 'x1'.repeat(20);
const samples = {
  telegram: `12345678:${body}`, anthropic: `sk-${'ant-'}${body}`, github: `ghp${'_'}${body}`, githubFine: `github${'_pat_'}${body}`,
  slack: `xox${'b-'}${body}`, google: `AI${'za'}${body}`, aws: `AK${'IA'}${'Q7'.repeat(8)}`, groq: `gsk${'_'}${body}`, hf: `hf${'_'}${body}`,
  jwt: `eyJ${body}.${body}.${body}`,
};

test('redact hides bare credentials, not only "token=..." pairs', () => {
  for (const [name, value] of Object.entries(samples)) {
    for (const text of [`found ${value} in the log`, `{"value":"${value}"}`, `(${value})`]) {
      const out = redact(text);
      assert.ok(!out.includes(value) && !out.includes(body) && out.includes('[hidden]'), `${name}: ${out}`);
    }
    assert.ok(!safeReason(new Error(`failed: ${value}`)).includes(value), name);
  }
  assert.equal(redact(`{"password": "two words", "a": 1}`), '{"[hidden], "a": 1}');
  assert.equal(redact(`git clone https://me:${'p4ss'}word@example.com/x.git`), 'git clone https://[hidden]@example.com/x.git');
  const pem = ['-----BEGIN RSA', 'PRIVATE KEY-----'].join(' ');
  assert.equal(redact(`key:\n${pem}\nabc\ndef`), 'key:\n[hidden]');
});

test('redact leaves ordinary report text alone and stays linear', () => {
  const text = 'Branch orbit/tmp @ fda238a, https://example.com/a:b?x=1, tokens 45k, scikit sk-learn, 12:30, 12345:short, user@example.com';
  assert.equal(redact(text), text);
  const started = Date.now();
  redact('https://a:'.repeat(20000)); redact('eyJ'.repeat(30000)); redact('-----BEGIN PRIVATE '.repeat(20000));
  assert.ok(Date.now() - started < 2000);
});

test('the installation\'s own secrets are masked by value anywhere in an outgoing Telegram request', () => {
  const secret = 'correct horse 42 battery';
  const mask = createSecretMask({ ADMIN_PASSWORD: secret, BOT_TOKEN: samples["telegram"], SHORT_TOKEN: 'abc',
    METRICS_TOKEN_FILE: '/run/metrics', PATH: '/usr/local/bin:/usr/bin' });
  const request = { chat_id: 1, text: `the file says ${secret}!`, reply_markup: { inline_keyboard: [[{ text: samples.telegram }]] }, cover: Buffer.from('x') };
  const out = mask(request);
  assert.equal(out.text, 'the file says [hidden]!');
  assert.equal(out.reply_markup.inline_keyboard[0][0].text, '[hidden]');
  assert.equal(out.cover, request.cover);
  const plain = { text: 'abc /run/secrets/metrics /usr/local/bin:/usr/bin' };
  assert.equal(mask(plain), plain);
  assert.equal(createSecretMask({})(plain), plain);
});

test('every way out to Telegram in the bot goes through the mask', () => {
  const bot = readFileSync(new URL('../src/bot/bot.mjs', import.meta.url), 'utf8');
  for (const name of ['tg', 'tgSendDocument', 'tgSendVoice', 'uploadArtifact', 'sendRichPost']) {
    const start = bot.search(new RegExp(`async function ${name} ?\\(`));
    assert.ok(start > 0, name);
    assert.match(bot.slice(start, start + 260), /maskSecrets\(/, name);
  }
  assert.match(bot, /errSnippet = redact\(/);
});
