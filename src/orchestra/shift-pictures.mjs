import fs from 'node:fs';
import { basename, extname, join, relative, resolve, sep } from 'node:path';

// Pictures of the night: copies of the images an executor named in its evidence, taken while its folder still exists.
export const PICTURES_MAX = 10;
const SIZE_MAX = 9 * 1024 * 1024; // Telegram takes photos of up to 10 MB
const kinds = { '.png': b => b.toString('latin1', 1, 4) === 'PNG', '.jpg': b => b[0] === 0xff && b[1] === 0xd8, '.jpeg': b => b[0] === 0xff && b[1] === 0xd8,
  '.webp': b => b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP' };
export const isPicture = file => typeof file === 'string' && Object.hasOwn(kinds, extname(file).toLowerCase());

// Only a real image inside the folder of the task: no links out of it, no hidden folders, nothing renamed to .png.
export function readPicture(cwd, file) {
  if (!isPicture(file)) return null;
  let fd;
  try {
    const root = fs.realpathSync(cwd), path = fs.realpathSync(resolve(root, file)), rel = relative(root, path);
    if (!rel || rel.startsWith('..') || rel.split(sep).some(part => part.startsWith('.')) || !isPicture(path)) return null;
    fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    if (process.platform === 'linux' && fs.readlinkSync(`/proc/self/fd/${fd}`) !== path) return null;
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size < 16 || stat.size > SIZE_MAX) return null;
    const bytes = Buffer.alloc(stat.size);
    if (fs.readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length || !kinds[extname(path).toLowerCase()](bytes)) return null;
    return { name: basename(path), bytes };
  } catch { return null; } finally { if (fd !== undefined) fs.closeSync(fd); }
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
