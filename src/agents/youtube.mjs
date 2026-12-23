#!/usr/bin/env node
// YouTube access for agents: search, fetch (metadata + transcript), analyze (visual review via Astra).
// Used by scripts/agent-bridge.mjs (MCP tools youtube_search / youtube_fetch / youtube_analyze) and
// directly: node src/agents/youtube.mjs search "query" | fetch <url> | analyze <url> [question]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { SEARCH_PATH } from './agents.mjs';

export const LIMITS = {
  searchMax: 10,
  fetchMaxSec: 3 * 3600,        // refuse transcribing audio longer than this (subtitles are always fine)
  analyzeMaxSec: 45 * 60,       // visual analysis only for videos up to this long
  audioMaxBytes: 120 * 1024 * 1024,
  videoMaxBytes: 250 * 1024 * 1024,
  transcriptMaxChars: 60000,
  frames: 12, framesMax: 24,
  chunkSec: 600,
  staleMs: 3600_000,
};
const TMP_PREFIX = 'orbit-youtube-';
const LEGACY_TMP_PREFIX = 'agy-youtube-'; // left by older versions; still swept
const ID_RE = /^[A-Za-z0-9_-]{11}$/;
const ytBin = () => process.env.YT_DLP_BIN || 'yt-dlp';

export class YoutubeError extends Error {}

const BLOCK_RE = /Sign in to confirm|not a bot|HTTP Error 429|Too Many Requests/i;
export function friendlyError(text) {
  const t = String(text || '');
  if (BLOCK_RE.test(t)) {
    return 'YouTube blocked this server IP (bot check). The owner must provide YT_COOKIES_FILE (Netscape cookies.txt from a logged-in browser) or YT_PROXY (residential proxy URL) in the bot environment.';
  }
  if (/Video unavailable|Private video|removed|not available|age/i.test(t)) return 'Video is unavailable (private, removed, age/region restricted).';
  if (/ENOENT/.test(t)) return 'yt-dlp or ffmpeg is not installed on the server.';
  return t.split('\n').filter(Boolean).slice(-3).join(' ').slice(0, 400);
}

// Accepts only a single video: watch?v=, youtu.be/, shorts/, live/, embed/, or a bare 11-char ID.
export function parseVideoId(input) {
  const s = String(input || '').trim();
  if (ID_RE.test(s)) return s;
  let u;
  try { u = new URL(s); } catch { throw new YoutubeError('Not a YouTube video link.'); }
  if (!/^https?:$/.test(u.protocol)) throw new YoutubeError('Not a YouTube video link.');
  const host = u.hostname.replace(/^(www|m|music)\./, '');
  let id = null;
  if (host === 'youtu.be') id = u.pathname.split('/')[1];
  else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    if (u.pathname === '/watch') id = u.searchParams.get('v');
    else { const m = u.pathname.match(/^\/(shorts|live|embed|v)\/([^/]+)/); id = m?.[2]; }
  }
  if (!id || !ID_RE.test(id)) throw new YoutubeError('Not a YouTube video link (playlists/channels are not supported).');
  return id;
}
const videoUrl = (id) => `https://www.youtube.com/watch?v=${id}`;

function run(cmd, args, { timeoutMs = 120000, cwd, maxOut = 20 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, PATH: SEARCH_PATH };
    const c = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '', done = false;
    const t = setTimeout(() => { if (!done) { c.kill('SIGKILL'); } }, timeoutMs);
    c.stdout.on('data', (b) => { if (out.length < maxOut) out += b; });
    c.stderr.on('data', (b) => { err = (err + b).slice(-8000); });
    c.on('error', (e) => { done = true; clearTimeout(t); reject(new YoutubeError(friendlyError(e.code === 'ENOENT' ? 'ENOENT ' + cmd : e.message))); });
    c.on('close', (code, sig) => {
      done = true; clearTimeout(t);
      if (sig) return reject(new YoutubeError(`${path.basename(cmd)} timed out`));
      if (code) return reject(new YoutubeError(friendlyError(err || out)));
      resolve(out);
    });
  });
}

function ytArgs() {
  // First: a yt-dlp.conf in the working folder (someone's repository) can load plugins, i.e. run code.
  const a = ['--ignore-config', '--js-runtimes', 'node', '--no-playlist', '--no-warnings', '--no-progress', '--socket-timeout', '20', '--retries', '2'];
  if (process.env.YT_COOKIES_FILE) a.push('--cookies', process.env.YT_COOKIES_FILE);
  if (process.env.YT_PROXY) a.push('--proxy', process.env.YT_PROXY);
  return a;
}
const yt = (args, opts) => run(ytBin(), [...ytArgs(), ...args], opts);

let active = 0;
async function limited(fn) {
  if (active >= 2) throw new YoutubeError('Too many concurrent YouTube jobs; retry in a minute.');
  active++;
  try { return await fn(); } finally { active--; }
}

function sweepStale() {
  try {
    for (const n of fs.readdirSync(os.tmpdir())) {
      if (!n.startsWith(TMP_PREFIX) && !n.startsWith(LEGACY_TMP_PREFIX)) continue;
      const p = path.join(os.tmpdir(), n);
      try { if (Date.now() - fs.statSync(p).mtimeMs > LIMITS.staleMs) fs.rmSync(p, { recursive: true, force: true }); } catch {}
    }
  } catch {}
}
async function withTmp(fn) {
  sweepStale();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), TMP_PREFIX));
  try { return await fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

// ---------- search ----------
export async function youtubeSearch({ query, limit = 5 } = {}) {
  if (typeof query !== 'string' || !query.trim() || query.length > 200) throw new YoutubeError('Provide a search query (up to 200 chars).');
  const n = Math.min(Math.max(Math.floor(Number(limit)) || 5, 1), LIMITS.searchMax);
  const out = await yt(['--flat-playlist', '--dump-json', `ytsearch${n}:${query.replace(/[\r\n]+/g, ' ').trim()}`], { timeoutMs: 60000 });
  return out.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean).map((v) => ({
    id: v.id, url: videoUrl(v.id), title: v.title, channel: v.channel || v.uploader, durationSec: v.duration ?? null,
    views: v.view_count ?? null, uploadDate: v.upload_date ?? null, description: (v.description || '').slice(0, 300),
  }));
}

// ---------- subtitles ----------
export function vttToText(vtt) {
  const out = [];
  let prev = '';
  for (const raw of String(vtt).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || /^(WEBVTT|Kind:|Language:|NOTE)/.test(line) || /-->/.test(line) || /^\d+$/.test(line)) continue;
    const text = line.replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\s+/g, ' ').trim();
    if (!text || text === prev) continue;
    // rolling auto-captions repeat the previous line as a prefix of the next
    if (prev && text.startsWith(prev)) out[out.length - 1] = text; else out.push(text);
    prev = text;
  }
  return out.join(' ').replace(/\s+/g, ' ').trim();
}

function pickSub(files, langs) {
  const score = (f) => {
    const m = f.match(/\.([A-Za-z0-9-]+)\.vtt$/); const code = m?.[1] || '';
    const i = langs.findIndex((l) => code === l || code.startsWith(l + '-'));
    return (i < 0 ? 99 : i) * 2 + (/-orig$/.test(code) ? 0 : 1);
  };
  return [...files].sort((a, b) => score(a) - score(b))[0];
}

async function fetchSubs(dir, id, langs) {
  const sel = langs.flatMap((l) => [l, `${l}-orig`]).join(',');
  try {
    await yt(['--skip-download', '--write-subs', '--write-auto-subs', '--sub-langs', sel, '--sub-format', 'vtt', '-o', path.join(dir, '%(id)s'), '--', videoUrl(id)], { timeoutMs: 90000 });
  } catch (e) { if (/blocked/.test(e.message)) throw e; /* partial failures (429 on one lang) still leave usable files */ }
  const files = fs.readdirSync(dir).filter((f) => f.startsWith(id) && f.endsWith('.vtt'));
  if (!files.length) return null;
  const f = pickSub(files, langs);
  const text = vttToText(fs.readFileSync(path.join(dir, f), 'utf8'));
  return text ? { text, lang: f.match(/\.([A-Za-z0-9-]+)\.vtt$/)?.[1] } : null;
}

// ---------- STT ----------
// Groq STT only if STT_API_KEY was explicitly given to this process (the bot strips it from agent
// environments by design); otherwise an audio-capable agent (agy) listens to the chunks.
async function sttGroq(file) {
  const form = new FormData();
  form.append('file', new Blob([fs.readFileSync(file)], { type: 'audio/ogg' }), 'chunk.ogg');
  form.append('model', process.env.STT_MODEL || 'whisper-large-v3');
  form.append('response_format', 'json');
  form.append('temperature', '0');
  const r = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
    method: 'POST', headers: { authorization: `Bearer ${process.env.STT_API_KEY.trim()}` }, body: form, signal: AbortSignal.timeout(120000), redirect: 'error',
  });
  if (!r.ok) throw new YoutubeError(`STT API error ${r.status}`);
  return ((await r.json()).text || '').trim();
}
async function sttAgent(file, cwd) {
  const bin = process.env.AGY_BIN || 'agy';
  const prompt = `Listen to the audio file ${file} with the file-reading tool and output ONLY a verbatim transcript of the speech, with no explanations or formatting.`;
  return (await run(bin, ['--mode', 'plan', '--print=' + prompt], { cwd, timeoutMs: 240000 })).trim();
}

async function transcribeAudio(dir, id) {
  await yt(['-f', 'worstaudio[ext=m4a]/worstaudio', '--max-filesize', String(LIMITS.audioMaxBytes), '-o', path.join(dir, `a_${id}.%(ext)s`), '--', videoUrl(id)], { timeoutMs: 600000 });
  const src = fs.readdirSync(dir).find((f) => f.startsWith(`a_${id}.`));
  if (!src) throw new YoutubeError('Audio download failed (file too large?).');
  await run('ffmpeg', ['-v', 'error', '-y', '-i', path.join(dir, src), '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'libopus', '-b:a', '24k',
    '-f', 'segment', '-segment_time', String(LIMITS.chunkSec), path.join(dir, `c_%03d.ogg`)], { timeoutMs: 600000 });
  const chunks = fs.readdirSync(dir).filter((f) => /^c_\d+\.ogg$/.test(f)).sort();
  const useGroq = Boolean(process.env.STT_API_KEY?.trim());
  const parts = [];
  for (const c of chunks) parts.push(await (useGroq ? sttGroq(path.join(dir, c)) : sttAgent(path.join(dir, c), dir)));
  return { text: parts.join(' ').replace(/\s+/g, ' ').trim(), engine: useGroq ? 'groq' : 'agy' };
}

// ---------- fetch ----------
async function metadata(id) {
  const j = JSON.parse(await yt(['--skip-download', '--dump-single-json', '--', videoUrl(id)], { timeoutMs: 90000 }));
  return {
    id, url: videoUrl(id), title: j.title, channel: j.channel || j.uploader, uploadDate: j.upload_date, durationSec: j.duration,
    views: j.view_count, likes: j.like_count, comments: j.comment_count, tags: (j.tags || []).slice(0, 20), categories: j.categories,
    description: (j.description || '').slice(0, 2000), chapters: (j.chapters || []).map((c) => ({ t: c.start_time, title: c.title })),
    isLive: Boolean(j.is_live),
  };
}

export async function youtubeFetch({ url, lang, transcribe = true } = {}) {
  const id = parseVideoId(url);
  return limited(() => withTmp(async (dir) => {
    const meta = await metadata(id);
    if (meta.isLive) throw new YoutubeError('Live streams are not supported.');
    const langs = [...new Set([lang, 'ru', 'en'].filter(Boolean))];
    let transcript = null, source = 'none', note;
    const subs = await fetchSubs(dir, id, langs);
    if (subs) { transcript = subs.text; source = `subtitles:${subs.lang}`; }
    else if (transcribe) {
      if (meta.durationSec > LIMITS.fetchMaxSec) note = `No subtitles; audio transcription skipped: video longer than ${LIMITS.fetchMaxSec / 3600} h.`;
      else { const r = await transcribeAudio(dir, id); transcript = r.text; source = `stt:${r.engine}`; }
    }
    let truncated = false;
    if (transcript && transcript.length > LIMITS.transcriptMaxChars) { transcript = transcript.slice(0, LIMITS.transcriptMaxChars); truncated = true; }
    return { ...meta, transcriptSource: source, transcriptTruncated: truncated, transcript, ...(note ? { note } : {}) };
  }));
}

// ---------- analyze (visual, via Astra) ----------
export async function youtubeAnalyze({ url, question, frames = LIMITS.frames } = {}) {
  const id = parseVideoId(url);
  const nFrames = Math.min(Math.max(Math.floor(Number(frames)) || LIMITS.frames, 3), LIMITS.framesMax);
  const q = (typeof question === 'string' && question.trim()) ? question.trim().slice(0, 1500)
    : 'Describe what happens in the video: structure, visual style, delivery, editing, on-screen text, key attention-retention techniques.';
  return limited(() => withTmp(async (dir) => {
    const meta = await metadata(id);
    if (meta.isLive) throw new YoutubeError('Live streams are not supported.');
    if (!meta.durationSec || meta.durationSec > LIMITS.analyzeMaxSec) throw new YoutubeError(`Visual analysis supports videos up to ${LIMITS.analyzeMaxSec / 60} min.`);
    await yt(['-f', 'worstvideo[height>=360]/worstvideo/worst', '--max-filesize', String(LIMITS.videoMaxBytes), '-o', path.join(dir, 'v.%(ext)s'), '--', videoUrl(id)], { timeoutMs: 600000 });
    const vf = fs.readdirSync(dir).find((f) => f.startsWith('v.'));
    if (!vf) throw new YoutubeError('Video download failed (file too large?).');
    const fps = (nFrames / meta.durationSec).toFixed(6);
    await run('ffmpeg', ['-v', 'error', '-y', '-i', path.join(dir, vf), '-vf', `fps=${fps},scale=768:-2`, '-frames:v', String(nFrames), '-q:v', '4', path.join(dir, 'f_%02d.jpg')], { timeoutMs: 300000 });
    const imgs = fs.readdirSync(dir).filter((f) => /^f_\d+\.jpg$/.test(f)).sort().map((f) => path.join(dir, f));
    if (!imgs.length) throw new YoutubeError('Could not extract frames.');
    const step = Math.round(meta.durationSec / imgs.length);
    let transcript = '';
    try { const s = await fetchSubs(dir, id, ['ru', 'en']); if (s) transcript = s.text.slice(0, 12000); } catch {}
    const prompt = `You are given ${imgs.length} frames from the YouTube video "${meta.title}" (channel ${meta.channel}, ${meta.durationSec} s), `
      + `evenly spaced, about every ${step} s in order (frame 1 is roughly the start). The frame files are attached as images.\n`
      + (transcript ? `Transcript (may be truncated): ${transcript}\n` : '')
      + `Task: ${q}`;
    const model = process.env.YT_ANALYZE_MODEL || 'gpt-6.3-astra';
    const args = ['exec', '--ephemeral', '--skip-git-repo-check', '--sandbox', 'read-only', '-C', dir, '-m', model, ...imgs.flatMap((i) => ['-i', i]), '--', prompt];
    const answer = (await run(process.env.CODEX_BIN || 'codex', args, { cwd: dir, timeoutMs: 300000 })).trim();
    return { id, title: meta.title, channel: meta.channel, durationSec: meta.durationSec, frames: imgs.length, model, analysis: answer };
  }));
}

// ---------- CLI ----------
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd, arg, ...rest] = process.argv.slice(2);
  try {
    const res = cmd === 'search' ? await youtubeSearch({ query: arg, limit: Number(rest[0]) || 5 })
      : cmd === 'fetch' ? await youtubeFetch({ url: arg, lang: rest[0] })
      : cmd === 'analyze' ? await youtubeAnalyze({ url: arg, question: rest.join(' ') })
      : (() => { throw new YoutubeError('Usage: youtube.mjs search <query> [limit] | fetch <url> [lang] | analyze <url> [question]'); })();
    console.log(JSON.stringify(res, null, 2));
  } catch (e) { console.error('Error: ' + e.message); process.exitCode = 1; }
}
