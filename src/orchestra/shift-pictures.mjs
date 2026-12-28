import fs from 'node:fs';
import { basename, extname, join, relative, resolve, sep } from 'node:path';

// Pictures of the night: copies of the images an executor named in its evidence, taken while its folder still exists.
export const PICTURES_MAX = 10;
const SIZE_MAX = 9 * 1024 * 1024; // Telegram takes photos of up to 10 MB
const kinds = { '.png': b => b.toString('latin1', 1, 4) === 'PNG', '.jpg': b => b[0] === 0xff && b[1] === 0xd8, '.jpeg': b => b[0] === 0xff && b[1] === 0xd8,
  '.webp': b => b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP' };
export const isPicture = file => typeof file === 'string' && Object.hasOwn(kinds, extname(file).toLowerCase());
const CLIP_MAX = 45 * 1024 * 1024; // the bot sends files of up to 50 MB
const clips = { '.mp4': b => b.toString('latin1', 4, 8) === 'ftyp' };
export const isClip = file => typeof file === 'string' && Object.hasOwn(clips, extname(file).toLowerCase());

// Only a real image inside the folder of the task: no links out of it, no hidden folders, nothing renamed to .png.
export const readPicture = (cwd, file) => isPicture(file) ? readMedia(cwd, file, kinds, SIZE_MAX) : null;
export const readClip = (cwd, file) => isClip(file) ? readMedia(cwd, file, clips, CLIP_MAX) : null;
function readMedia(cwd, file, types, max) {
  const known = name => Object.hasOwn(types, extname(name).toLowerCase());
  let fd;
  try {
    const root = fs.realpathSync(cwd), path = fs.realpathSync(resolve(root, file)), rel = relative(root, path);
    if (!rel || rel.startsWith('..') || rel.split(sep).some(part => part.startsWith('.')) || !known(path)) return null;
    fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    if (process.platform === 'linux' && fs.readlinkSync(`/proc/self/fd/${fd}`) !== path) return null;
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size < 16 || stat.size > max) return null;
    const bytes = Buffer.alloc(stat.size);
    if (fs.readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length || !types[extname(path).toLowerCase()](bytes)) return null;
    return { name: basename(path), bytes };
  } catch { return null; } finally { if (fd !== undefined) fs.closeSync(fd); }
}

// Length of an mp4 in seconds from its movie header; null when it does not say.
export function clipSeconds(bytes) {
  const at = bytes.indexOf('mvhd', 0, 'latin1') + 4;
  if (at < 4 || at + 32 > bytes.length) return null;
  const long = bytes[at] === 1, scale = bytes.readUInt32BE(at + (long ? 20 : 12));
  const length = long ? Number(bytes.readBigUInt64BE(at + 24)) : bytes.readUInt32BE(at + 16);
  return scale && length ? length / scale : null;
}

const folder = (dir, id) => join(dir, 'shift-pictures', id);
export function keepPicture(dir, id, cwd, file, number) {
  const picture = readPicture(cwd, file);
  if (!picture || !/^[a-f0-9-]{8,40}$/.test(id)) return null;
  try {
    fs.mkdirSync(folder(dir, id), { recursive: true, mode: 0o700 });
    const name = `${number}${extname(picture.name).toLowerCase()}`;
    fs.writeFileSync(join(folder(dir, id), name), picture.bytes, { mode: 0o600 });
    return name;
  } catch { return null; }
}
export function loadPicture(dir, id, name) {
  try { return fs.readFileSync(join(folder(dir, id), basename(name))); } catch { return null; }
}
export function dropPictures(dir, id) {
  if (dir && /^[a-f0-9-]{8,40}$/.test(id)) try { fs.rmSync(folder(dir, id), { recursive: true, force: true }); } catch {}
}
