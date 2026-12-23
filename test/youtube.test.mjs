import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseVideoId, vttToText, friendlyError, youtubeSearch, youtubeFetch } from '../src/agents/youtube.mjs';

test('parseVideoId accepts only single YouTube videos', () => {
  for (const u of ['dQw4w9WgXcQ', 'https://youtu.be/dQw4w9WgXcQ?t=5', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=x', 'https://m.youtube.com/shorts/dQw4w9WgXcQ'])
    assert.equal(parseVideoId(u), 'dQw4w9WgXcQ');
  for (const u of ['https://example.com/watch?v=dQw4w9WgXcQ', '--exec x', 'https://youtube.com/playlist?list=abc', 'file:///etc/passwd', ''])
    assert.throws(() => parseVideoId(u));
});

test('vttToText strips cues and rolling-caption duplicates', () => {
  const vtt = 'WEBVTT\nKind: captions\n\n00:00:00.000 --> 00:00:02.000\nHello <c>world</c>\n\n00:00:02.000 --> 00:00:03.000\nHello world\nhow are you\n\n00:00:03.000 --> 00:00:04.000\nhow are you\n';
  assert.equal(vttToText(vtt), 'Hello world how are you');
});

test('bot-check errors explain what the owner must provide', () => {
  assert.match(friendlyError("Sign in to confirm you’re not a bot"), /YT_COOKIES_FILE.*YT_PROXY/);
});

test('inputs are validated before any process starts', async () => {
  await assert.rejects(youtubeSearch({ query: '' }));
  await assert.rejects(youtubeFetch({ url: 'https://example.com/x' }));
});

test('a yt-dlp.conf in the project folder is not read', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-'));
  t.after(() => { delete process.env.YT_DLP_BIN; fs.rmSync(dir, { recursive: true, force: true }); });
  const bin = path.join(dir, 'yt-dlp');
  fs.writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' "$@" > ${dir}/args\nexit 1\n`, { mode: 0o755 });
  process.env.YT_DLP_BIN = bin;
  await assert.rejects(youtubeSearch({ query: 'x' }));
  assert.equal(fs.readFileSync(path.join(dir, 'args'), 'utf8').split('\n')[0], '--ignore-config');
});
