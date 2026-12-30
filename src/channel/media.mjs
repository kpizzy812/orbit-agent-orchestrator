// A selection is ordered. Bot file IDs belong to the bot; the userbot instead uses the original MTProto
// message and media ID, or the message containing the owner's preview. Binary data never enters the store.
import { createHash } from 'node:crypto';
import { t } from '../i18n.mjs';
import { coverFormat } from '../bot/telegram-post.mjs';

const types = ['animation', 'video', 'photo', 'audio', 'voice', 'document'];
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const uploadLimit = (type) => type === 'photo' ? 10 * 1024 * 1024 : 50 * 1024 * 1024;

export function messageMedia(message) {
  function collect(block) {
    for (const type of types) {
      const field = block[type] || (type === 'voice' && block.voice_note);
      if (!field) continue;
      const file = Array.isArray(field) ? field.at(-1) : field;
      if (!file?.file_id) continue;
      return [{ type, fileId: file.file_id, size: file.file_size || 0, mime: file.mime_type,
        width: file.width, height: file.height, duration: file.duration }];
    }
    if (block.video_note || block.paid_media || block.sticker) return [{ type: 'unsupported' }];
    return (block.blocks || block.items || []).flatMap(collect);
  }
  return collect(message.rich_message || message);
}

export function remoteMedia(items, peer) {
  return (items || []).map(({ type, size, key, msg, mime }) => ({
    type, size, key, mime, ref: { ...peer, msg: msg || peer.msg },
  }));
}

const linkType = { animation: 'video', voice_note: 'audio' };
const inputType = (type) => type === 'voice' ? 'voice_note' : type;
const tag = { photo: 'img', video: 'video', audio: 'audio', document: 'tg-document' };
function mediaHtml({ id, media }) {
  const type = linkType[media.type] || media.type;
  const name = tag[type];
  const src = `tg://${type}?id=${id}`;
  return name === 'img' ? `<img src="${src}"/>` : `<${name} src="${src}"></${name}>`;
}

export function mediaPost(html, files, uploads = []) {
  if (!files.length) return { rich_message: { html } };
  const media = files.map((file, i) => {
    const id = `m${i}`;
    return { id, media: { type: inputType(file.type), media: file.fileId || `attach://${id}` } };
  });
  const blocks = media.map(mediaHtml).join('');
  const gallery = files.length > 1 && files.every((x) => ['photo', 'video'].includes(x.type));
  const content = gallery ? `<tg-collage>${blocks}</tg-collage>` : blocks;
  const heading = /^\s*<h1>[\s\S]*?<\/h1>/.exec(html)?.[0] || '';
  const body = heading ? `${heading}\n${content}${html.slice(heading.length)}` : `${content}\n${html}`;
  return { rich_message: { html: body, media }, ...(uploads.length ? { uploads } : {}) };
}

export async function prepareMedia(files, userbot) {
  const ready = [], uploads = [], missing = [];
  for (const [index, file] of files.entries()) {
    if (!types.includes(file.type)) { missing.push(index + 1); continue; }
    if (file.fileId) { ready.push(file); continue; }
    try {
      if (!file.ref || file.size > uploadLimit(file.type)) throw new Error('unavailable');
      const { data } = await userbot.call('tg_media', { media_from: file.ref, key: file.key });
      const bytes = Buffer.from(data || '', 'base64');
      if (!bytes.length || bytes.length > uploadLimit(file.type) || (file.size && bytes.length !== file.size)) throw new Error('size');
      if (file.type === 'photo') coverFormat(bytes);
      const hash = digest(bytes);
      if (file.hash && hash !== file.hash) throw new Error('changed');
      uploads.push({ id: `m${ready.length}`, type: inputType(file.type), mime: file.mime, data });
      ready.push({ ...file, hash });
    } catch { missing.push(index + 1); }
  }
  return { ready, uploads, missing };
}

// Reuse Telegram's file IDs after the first multipart upload, including on an edited draft.
export function previewFiles(ready, msg) {
  if (!ready.length || !msg.rich_message?.blocks) return ready;
  const sent = messageMedia(msg);
  if (sent.length !== ready.length || sent.some((item, i) => item.type !== ready[i].type)) return null;
  return ready.map((item, i) => item.fileId ? item : { ...item, fileId: sent[i].fileId });
}

export async function userbotFiles(files, preview, userbot, download) {
  if (!files.length) return [];
  if (files.every((file) => file.ref && file.key)) return files;
  // A userbot in the delivery forum can reuse the preview directly, even for videos above the getFile limit.
  if (/^-100[1-9]\d*$/.test(String(preview?.chatId))) {
    const ref = { id: String(preview.chatId).slice(4), msg: preview.messageId };
    const got = await userbot.call('tg_media', { media_from: ref }).catch(() => null);
    if (got?.items?.length === files.length && got.items.every((item, i) => item.type === files[i].type)) {
      return remoteMedia(got.items, ref);
    }
  }
  const result = [];
  let inlineBytes = 0;
  for (const file of files) {
    if (file.ref && file.key) { result.push(file); continue; }
    if (!download || file.size > 20 * 1024 * 1024 || inlineBytes + file.size > 50 * 1024 * 1024) throw new Error(t('The userbot cannot access the preview. Publish via the bot or replace the media.'));
    const bytes = await download(file.fileId);
    inlineBytes += bytes?.length || 0;
    if (!bytes?.length || inlineBytes > 50 * 1024 * 1024 || (file.size && file.size !== bytes.length)) throw new Error(t('Could not read all the media. Check the draft.'));
    result.push({ ...file, data: bytes.toString('base64') });
  }
  return result;
}
