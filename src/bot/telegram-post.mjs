import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { t } from '../i18n.mjs';
import { plainText, spaceParagraphs } from '../channel/text.mjs';
import { cliTextFailure } from '../agents/cli-failure.mjs';
import { escapeRichDollars } from './rich-dollar.mjs';

const assert = (ok, reason) => { if (!ok) throw new Error(reason); };

// Only trusted configuration can authorize a destination, never the request or saved approval.
export function configuredPostChannel(value = process.env.TELEGRAM_POST_CHANNEL) {
  const channel = typeof value === 'string' ? value.trim() : '';
  return /^(?:@[a-z][a-z0-9_]{3,31}|-100\d+)$/i.test(channel) ? channel : null;
}

function publicationChannel(value) {
  const channel = configuredPostChannel(value);
  assert(channel, t('Publishing is disabled: set TELEGRAM_POST_CHANNEL (@username or a -100… channel ID). Preview is available.'));
  return channel;
}

const coverTag = '<img src="tg://photo?id=cover"/>';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

export function validatePost(text, format = 'html') {
  assert(['html','markdown'].includes(format), t('Post format: html or markdown.'));
  assert(typeof text === 'string' && text.trim(), t('The post text must not be empty.'));
  assert(!cliTextFailure(plainText(text)), t('This is a CLI service message (limit, sign-in or error), not a post.'));
  assert(Array.from(text).length <= 32768, t('The Rich Message is longer than 32768 characters. Shorten the post.'));
}

function withCover(text, format, photo) {
  const marker = format === 'html' ? /<img\s+[^>]*?\bsrc\s*=\s*["']tg:\/\/photo\?id=cover["'][^>]*>/i
    : /!\[[^\]\n]*\]\(tg:\/\/photo\?id=cover\)/;
  if (!photo) {
    assert(!marker.test(text), t('For a cover, specify photo.'));
    return text;
  }
  if (marker.test(text)) return text;
  return (format === 'html' ? coverTag : '![](tg://photo?id=cover)') + '\n' + text;
}

function banner(root, file) {
  assert(typeof file === 'string' && path.isAbsolute(file), t('Give an absolute path to a photo in the project.'));
  const real = fs.realpathSync(file);
  const rel = path.relative(fs.realpathSync(root), real);
  assert(!rel.startsWith('..') && !path.isAbsolute(rel) && rel.split(path.sep).length > 1 &&
    !rel.split(path.sep).some(p => p.startsWith('.')), t('The photo must be inside the project.'));
  const fd = fs.openSync(real, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const st = fs.fstatSync(fd);
    assert(st.isFile() && st.size > 0 && st.size <= 10*1024*1024, t('The photo must be up to 10 MB.'));
    const bytes = fs.readFileSync(fd);
    const png = bytes.subarray(0,8).toString('hex') === '89504e470d0a1a0a';
    assert(png || bytes.subarray(0,3).toString('hex') === 'ffd8ff', t('Only PNG and JPEG are supported.'));
    return {bytes, filename:png ? 'banner.png' : 'banner.jpg'};
  } finally { fs.closeSync(fd); }
}

// Keep only a digest in approval state; never read the original project path
// again after preview. Both worker and gateway can reconstruct the exact upload.
function snapshot(dir, bytes) {
  const folder = path.join(dir,'post-covers');
  fs.mkdirSync(folder,{recursive:true,mode:0o700});
  const hash = digest(bytes);
  const file = path.join(folder,hash);
  if (!fs.existsSync(file)) fs.writeFileSync(file,bytes,{flag:'wx',mode:0o600});
  else fs.utimesSync(file,new Date(),new Date());
  // Approval TTL is one day. Retain a margin for in-flight delivery.
  for (const name of fs.readdirSync(folder)) {
    if (!/^[a-f0-9]{64}$/.test(name)) continue;
    const old = path.join(folder,name);
    if (Date.now()-fs.lstatSync(old).mtimeMs > 2*86400000) fs.unlinkSync(old);
  }
  return hash;
}

function postPayload(chat_id, text, format, cover) {
  validatePost(text,format);
  const rich_message = {[format]:format === 'markdown' ? escapeRichDollars(text) : text};
  if (cover) rich_message.media = [{id:'cover',media:{type:'photo',media:'attach://cover'}}];
  return {method:'sendRichMessage',body:{chat_id,rich_message,...(cover ? {cover:cover.toString('base64')} : {})}};
}

export function coverFormat(bytes) {
  assert(bytes.length && bytes.length <= 10*1024*1024, 'Invalid cover size');
  const png = bytes.subarray(0,8).toString('hex') === '89504e470d0a1a0a';
  assert(png || bytes.subarray(0,3).toString('hex') === 'ffd8ff', 'Invalid image');
  return png ? 'png' : 'jpeg';
}

export function richForm({chat_id,message_thread_id,rich_message,cover,uploads,reply_markup}) {
  const form = new FormData();
  form.set('chat_id',String(chat_id));
  if (message_thread_id) form.set('message_thread_id',String(message_thread_id));
  form.set('rich_message',JSON.stringify(rich_message));
  if (reply_markup) form.set('reply_markup',JSON.stringify(reply_markup));
  if (cover || !uploads?.length) {
    assert(typeof cover === 'string' && cover.length <= 14*1024*1024, 'Invalid cover');
    const bytes = Buffer.from(cover,'base64');
    const png = coverFormat(bytes) === 'png';
    form.set('cover',new Blob([bytes],{type:png ? 'image/png' : 'image/jpeg'}),png ? 'cover.png' : 'cover.jpg');
  }
  for (const { id, type, data, mime } of uploads || []) {
    assert(/^m\d+$/.test(id) && !form.has(id) && rich_message.media.some((item) =>
      item.id === id && item.media.type === type && item.media.media === `attach://${id}`), 'Invalid attachment');
    const bytes = Buffer.from(data, 'base64');
    assert(bytes.length && bytes.length <= 50 * 1024 * 1024, 'Invalid attachment size');
    const formats = { video: 'video/mp4', animation: 'video/mp4', audio: 'audio/mpeg', voice_note: 'audio/ogg', document: 'application/octet-stream' };
    const contentType = type === 'photo' ? `image/${coverFormat(bytes)}`
      : /^[a-z]+\/[a-z0-9.+-]+$/i.test(mime || '') ? mime : formats[type];
    const ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'video/mp4': 'mp4', 'image/gif': 'gif', 'audio/mpeg': 'mp3', 'audio/ogg': 'ogg' };
    form.set(id, new Blob([bytes], { type: contentType }), `${id}.${ext[contentType] || 'bin'}`);
  }
  return form;
}

// The channel assistant's post after the owner pressed "Publish": the destination is the configured channel only, the
// vote is the timestamp of that button press (fresh for one minute) and the Rich HTML comes from the worker.
export function channelAssistantPost(payload, voteAt, channel, now=Date.now()) {
  assert(voteAt && now-voteAt <= 60000, t('No owner confirmation.'));
  const rich=payload?.rich_message;
  assert(rich && typeof rich.html === 'string' && rich.html && rich.html.length <= 32768, 'Invalid post');
  const chat_id=publicationChannel(channel);
  return {method:'sendRichMessage',body:{chat_id,rich_message:rich,...(payload.cover ? {cover:payload.cover} : {}),...(payload.uploads ? {uploads:payload.uploads} : {})}};
}

export function approvedPost(a, owner, generation, dir, channel, now=Date.now()) {
  const destination = publicationChannel(channel);
  assert(a?.kind === 'post' && a.status === 'publishing' && a.owner === owner && generation && a.generation === generation &&
    a.expiresAt > now && a.approvedAt != null && a.channel === destination && a.previewId, t('There is no valid publication approval.'));
  // Never reinterpret a pre-upgrade preview as an approved Rich Message.
  assert(a.format && !a.photoId, t('A new Rich preview is required.'));
  let cover;
  if (a.coverHash) {
    assert(/^[a-f0-9]{64}$/.test(a.coverHash),'Invalid snapshot');
    cover = fs.readFileSync(path.join(dir,'post-covers',a.coverHash));
    assert(digest(cover) === a.coverHash, t('The cover has changed.'));
  }
  return postPayload(destination,a.text,a.format,cover);
}

export async function preparePost(args, {root,dir,owner,send,canPublish,route,channel:configuredChannel}) {
  const {photo,channel,format='html',mode = channel ? 'channel' : 'preview'} = args;
  assert(['preview','channel'].includes(mode), t('Choose preview or channel.'));
  const publish = mode === 'channel';
  const destination = publish ? publicationChannel(configuredChannel) : null;
  if (publish) {
    assert(canPublish, t('Publishing is available to the administrator only.'));
    assert(channel === destination, t('Specify the channel set in TELEGRAM_POST_CHANNEL.'));
  }
  if (photo !== undefined) assert(typeof photo === 'string' && photo.trim(), t('Give the photo path.'));
  validatePost(args.text,format);
  // Telegram renders consecutive <p> blocks without a gap: give them the same blank line the channel pipeline adds,
  // so a post written as paragraphs keeps its breaks (the approval stores this text, preview and channel stay identical).
  const text = withCover(format === 'html' ? spaceParagraphs(args.text) : args.text,format,photo);
  const cover = photo ? banner(root,photo).bytes : null;
  const preview = postPayload(route?.chatId ?? owner,text,format,cover);
  if (route?.threadId > 1) preview.body.message_thread_id = route.threadId;
  const message = await send(preview.method,preview.body);
  assert(message?.message_id, t('Could not save the preview.'));
  const coverHash = publish && cover ? snapshot(dir,cover) : undefined;
  return {kind:'post',text,format,channel:destination,previewId:message.message_id,coverHash};
}
