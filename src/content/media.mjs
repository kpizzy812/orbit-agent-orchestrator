// Video for Telegram: what the player needs to know about a clip, and a copy right under the bot's limit when the file is over it.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { t } from '../i18n.mjs';

// The gateway and the file tool accept 45 MB; Telegram itself stops a bot at 50.
export const UPLOAD_LIMIT = 45 * 1024 * 1024;
const MIN_VIDEO_BPS = 1_000_000;
// About 6 Mbit/s for 1080p at 30 frames: below it a copy is visibly worse than a good export and is not called "almost the original".
const NEAR_BITS_PER_PIXEL = 0.1;
// Sound an mp4 takes as it is; anything else (PCM of a .mov) becomes AAC.
const MP4_AUDIO = ['aac', 'mp3', 'ac3', 'eac3', 'alac'];
// Shares of the limit to aim at: the first gives 46.5 MB, the next ones are for a clip the encoder did not hit exactly.
const SHARES = [0.9855, 0.95, 0.88];
export const megabytes = bytes => Math.max(1, Math.round(bytes / 1e6));

const execFileAsync = promisify(execFile);
const defaultRun = async (bin, args, timeout) => (await execFileAsync('nice', ['-n', '10', bin, ...args], { timeout, maxBuffer: 4 * 1024 * 1024 })).stdout;

// Telegram does not measure larger uploads by itself: without these fields a vertical clip is shown square and without a length.
export async function probeVideo(file, run = defaultRun) {
  const info = JSON.parse(await run('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,avg_frame_rate:format=duration', '-of', 'json', file], 60_000));
  const { width, height, avg_frame_rate: rate } = info.streams?.[0] || {}, duration = Number(info.format?.duration);
  if (!(width > 0 && height > 0 && duration > 0)) throw new Error(t('This is not a readable video.'));
  const [frames, seconds] = String(rate).split('/').map(Number);
  return { width, height, duration, fps: frames / seconds || null };
}

async function probeAudio(file, run) {
  const info = JSON.parse(await run('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=codec_name,bit_rate', '-of', 'json', file], 60_000)), stream = info.streams?.[0];
  if (!stream) return { bps: 0, args: [] };
  return MP4_AUDIO.includes(stream.codec_name) ? { bps: Number(stream.bit_rate) || 320_000, args: ['-c:a', 'copy'] } : { bps: 256_000, args: ['-c:a', 'aac', '-b:a', '256k'] };
}

// -> { path, meta, thumb, compressed, near }; near: the copy is close to the original. Everything it writes is inside `dir`; the original is only read.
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
  // Same resolution and frame rate, the sound untouched, two slow passes: the whole budget goes to the picture.
  const out = path.join(dir, 'video.mp4');
  // (the first one writes "mp4" to nowhere: with another format a clip of uneven frame rate would get other frames)
  const encode = (pass, bps, rest) => run('ffmpeg', ['-v', 'error', '-y', '-i', file, '-map', '0:v:0', ...(pass === 2 ? ['-map', '0:a:0?'] : []),
    '-c:v', 'libx264', '-preset', 'slow', '-pix_fmt', 'yuv420p', '-b:v', String(bps), '-pass', String(pass), '-passlogfile', path.join(dir, 'x264'), ...rest], 30 * 60_000);
  try {
    const audio = await probeAudio(file, run);
    let analysed = false;
    for (const share of SHARES) {
      const bps = Math.floor(limit * 8 * share / meta.duration) - audio.bps;
      if (bps < MIN_VIDEO_BPS) break;
      if (!analysed) await encode(1, bps, ['-an', '-f', 'mp4', '/dev/null']);
      analysed = true;
      await encode(2, bps, [...audio.args, '-movflags', '+faststart', out]);
      if (fs.statSync(out).size <= limit) return { path: out, meta, thumb, compressed: true, near: bps / (meta.width * meta.height * (meta.fps || 30)) >= NEAR_BITS_PER_PIXEL };
    }
  } catch (error) {
    throw new Error(t('The video is {size} MB, over the limit of {limit} MB, and it could not be compressed: {reason}', { size: megabytes(size), limit: megabytes(limit), reason: String(error.stderr || error.message).trim().slice(-160) }));
  }
  throw new Error(t('The video is {size} MB and too long for a copy of {limit} MB in watchable quality. Cut it or pass a smaller file.', { size: megabytes(size), limit: megabytes(limit) }));
}
