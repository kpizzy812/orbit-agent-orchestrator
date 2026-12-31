// Video for Telegram: what the player needs to know about a clip, and a smaller copy when the file is over the bot's limit.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { t } from '../i18n.mjs';

// The gateway and the file tool accept 45 MB; Telegram itself stops a bot at 50.
export const UPLOAD_LIMIT = 45 * 1024 * 1024;
const AUDIO_BPS = 160_000, MIN_VIDEO_BPS = 1_000_000;
export const megabytes = bytes => Math.max(1, Math.round(bytes / 1024 / 1024));

const execFileAsync = promisify(execFile);
const defaultRun = async (bin, args, timeout) => (await execFileAsync('nice', ['-n', '10', bin, ...args], { timeout, maxBuffer: 4 * 1024 * 1024 })).stdout;

// Telegram does not measure larger uploads by itself: without these fields a vertical clip is shown square and without a length.
export async function probeVideo(file, run = defaultRun) {
  const info = JSON.parse(await run('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height:format=duration', '-of', 'json', file], 60_000));
  const { width, height } = info.streams?.[0] || {}, duration = Number(info.format?.duration);
  if (!(width > 0 && height > 0 && duration > 0)) throw new Error(t('This is not a readable video.'));
  return { width, height, duration };
}

// -> { path, meta, thumb, compressed }. Everything it writes is inside `dir`; the original is only read.
export async function prepareVideo(file, { size, dir, cover = null, limit = UPLOAD_LIMIT, run = defaultRun }) {
  let meta = null, thumb = null;
  try { meta = await probeVideo(file, run); } catch (error) {
    // A small file can go without its measures (no ffmpeg on this host); a large one cannot be made smaller.
    if (size > limit) throw new Error(t('The video is {size} MB, over the limit of {limit} MB, and it could not be compressed: {reason}', { size: megabytes(size), limit: megabytes(limit), reason: error.code === 'ENOENT' ? 'ffmpeg' : String(error.message).slice(0, 160) }));
  }
  if (meta) {
    const out = path.join(dir, 'thumb.jpg');
    try {
      await run('ffmpeg', ['-v', 'error', '-y', '-i', cover || file, '-frames:v', '1', '-vf', 'scale=320:320:force_original_aspect_ratio=decrease', '-q:v', '6', out], 60_000);
      thumb = fs.readFileSync(out);
      if (thumb.length > 190 * 1024) thumb = null;
    } catch { thumb = null; }
  }
  if (size <= limit) return { path: file, meta, thumb, compressed: false };
  const out = path.join(dir, 'video.mp4');
  for (const share of [0.92, 0.75]) {
    const bps = Math.floor(limit * 8 * share / meta.duration) - AUDIO_BPS;
    if (bps < MIN_VIDEO_BPS) break;
    try {
      await run('ffmpeg', ['-v', 'error', '-y', '-i', file, '-map', '0:v:0', '-map', '0:a:0?', '-c:v', 'libx264', '-preset', 'medium', '-pix_fmt', 'yuv420p',
        '-b:v', String(bps), '-maxrate', String(Math.floor(bps * 1.2)), '-bufsize', String(bps * 2), '-c:a', 'aac', '-b:a', String(AUDIO_BPS), '-movflags', '+faststart', out], 20 * 60_000);
    } catch (error) {
      throw new Error(t('The video is {size} MB, over the limit of {limit} MB, and it could not be compressed: {reason}', { size: megabytes(size), limit: megabytes(limit), reason: String(error.stderr || error.message).trim().slice(-160) }));
    }
    if (fs.statSync(out).size <= limit) return { path: out, meta, thumb, compressed: true };
  }
  throw new Error(t('The video is {size} MB and too long for a copy of {limit} MB in watchable quality. Cut it or pass a smaller file.', { size: megabytes(size), limit: megabytes(limit) }));
}
