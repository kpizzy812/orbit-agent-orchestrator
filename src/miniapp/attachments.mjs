import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { t } from '../i18n.mjs';

// Files attached in the Mini App chat. They are stored the way the bot stores files from Telegram (the tmp folder,
// mode 0600, a sanitized name) and handed to the agent as a path in the prompt. Nothing is executed and nothing is
// ever served back: there is no download route, and the stored name never comes from the client as a path.
export const MAX_FILE = 20 * 1024 * 1024; // the same ceiling Telegram gives a bot for downloads
export const MAX_PER_MESSAGE = 10;
const TTL = 60 * 60 * 1000;
const PENDING_LIMIT = 40;

const sniff = buf => {
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';
  if (buf.length > 7 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return '.png';
  if (buf.length > 5 && /^GIF8[79]a$/.test(buf.subarray(0, 6).toString('latin1'))) return '.gif';
  if (buf.length > 11 && buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return '.webp';
  return '';
};
export const safeName = name => String(name || '').replace(/^.*[\\/]/, '').replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '').slice(0, 60);

const fail = (status, message) => Object.assign(new Error(message), { status });

export function createAttachments({ dir, now = Date.now, id = () => randomBytes(12).toString('hex'), maxFile = MAX_FILE }) {
  const pending = new Map();
  const sweep = () => {
    for (const [key, item] of pending) {
      if (now() - item.at <= TTL) continue;
      pending.delete(key);
      try { fs.unlinkSync(item.path); } catch { /* already gone */ }
    }
  };

  // data: Buffer. The type is decided by the content, not by what the browser claimed.
  function save({ name, data }, scope) {
    sweep();
    if (!Buffer.isBuffer(data) || !data.length) throw fail(400, t('The file is empty'));
    if (data.length > maxFile) throw fail(413, t('The file is too large (limit {mb} MB)', { mb: Math.floor(maxFile / 1_048_576) }));
    if (pending.size >= PENDING_LIMIT) throw fail(429, t('Too many files waiting. Send the message first.'));
    const image = sniff(data);
    const base = safeName(name);
    const ext = image || path.extname(base).slice(0, 12) || '.bin';
    const stem = base ? path.basename(base, path.extname(base)) : 'file';
    const key = id();
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `tma_${now()}_${key.slice(0, 8)}_${stem}${ext}`);
    fs.writeFileSync(file, data, { mode: 0o600, flag: 'wx' });
    pending.set(key, { scope, path: file, name: base || `file${ext}`, image: Boolean(image), size: data.length, at: now() });
    return { id: key, name: base || `file${ext}`, size: data.length, kind: image ? 'image' : 'file' };
  }

  // Resolve the ids of a message. Each id works once; unknown or expired ones are an error, never a silent skip.
  function take(ids, scope) {
    sweep();
    if (!Array.isArray(ids) || ids.length > MAX_PER_MESSAGE) throw fail(400, t('Too many attachments (up to {count})', { count: MAX_PER_MESSAGE }));
    const found = [];
    for (const key of ids) {
      const item = typeof key === 'string' ? pending.get(key) : null;
      if (!item || item.scope !== scope || found.includes(item)) throw fail(409, t('An attachment expired. Attach it again.'));
      found.push(item);
    }
    for (const key of ids) pending.delete(key);
    return found;
  }

  function discard(ids, scope) {
    for (const key of ids || []) {
      const item = pending.get(key);
      if (!item || item.scope !== scope) continue;
      pending.delete(key);
      try { fs.unlinkSync(item.path); } catch { /* already gone */ }
    }
  }

  return { save, take, discard, get size() { return pending.size; } };
}

// The task for the agent, in the same words the Telegram photo and document handlers use.
export function attachmentTask(files, caption = '') {
  const text = String(caption || '').trim();
  const images = files.filter(f => f.image), others = files.filter(f => !f.image);
  if (files.length === 1 && images.length === 1) {
    const prompt = text
      ? t('The user sent an image ({path}) with the request:\n{caption}\n\nLook at the image and carry out the request.', { path: images[0].path, caption: text })
      : t('The user sent an image ({path}). Look at it and describe what is in it / how you can help.', { path: images[0].path });
    return { prompt, imagePath: images[0].path, displayTitle: `🖼 ${text || images[0].name}` };
  }
  if (files.length === 1) {
    const prompt = text
      ? t('The user sent a file ({filePath}) with the request:\n{caption}\n\nStudy the file and carry out the request.', { filePath: others[0].path, caption: text })
      : t('The user sent a file ({filePath}). Study its contents and briefly answer what is in it / how you can help.', { filePath: others[0].path });
    return { prompt, displayTitle: `📎 ${text || others[0].name}` };
  }
  const list = files.map((f, i) => `${i + 1}: ${f.path}`).join(', ');
  const prompt = t('The user sent {length} files ({list}). Study all of them and {action}', {
    length: files.length, list, action: text ? t('carry out the request:\n{caption}', { caption: text }) : t('describe them / how you can help.'),
  });
  return {
    prompt, displayTitle: `📎 ${text || t('Files ×{length}', { length: files.length })}`,
    ...(images.length ? { imagePath: images.length === 1 ? images[0].path : images.map(f => f.path) } : {}),
  };
}
