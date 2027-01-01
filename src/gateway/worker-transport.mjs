import path from 'node:path';
// Only the gateway knows the Telegram bot token. Workers make scoped requests over IPC.
// Uploads above this size (base64 included) get three minutes instead of one.
export const LARGE_UPLOAD = 10 * 1024 * 1024;
let nextId = 0;
const pending = new Map();

export function gatewayCall(method, payload) {
  if (!process.send) throw new Error('Worker IPC is unavailable');
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('Telegram gateway timed out'));
    }, payload?.uploads || payload?.bytes?.length > LARGE_UPLOAD ? 200000 : 60000);
    pending.set(id, { resolve, reject, timer });
    process.send({ type: 'request', id, method, payload }, (err) => {
      if (err) {
        clearTimeout(timer);
        pending.delete(id);
        reject(err);
      }
    });
  });
}

export function handleGatewayResponse(message) {
  if (message?.type !== 'response') return false;
  const entry = pending.get(message.id);
  if (!entry) return true;
  pending.delete(message.id);
  clearTimeout(entry.timer);
  if (message.error) entry.reject(new Error(message.error));
  else entry.resolve(message.result);
  return true;
}

// The multipart body of a file a worker sends (base64 over IPC). Only the fields named here reach Telegram.
export function uploadForm(method, data) {
  if (typeof data.filename !== 'string' || !data.filename || data.filename.length > 200 ||
      typeof data.bytes !== 'string' || data.bytes.length > 65 * 1024 * 1024) {
    throw new Error('Invalid upload');
  }
  const bytes = Buffer.from(data.bytes, 'base64');
  if (!bytes.length || bytes.length > 45 * 1024 * 1024) throw new Error('Upload exceeds 45 MB');
  const form = new FormData();
  form.append('chat_id', String(data.chat_id));
  if (data.message_thread_id != null) form.append('message_thread_id', String(data.message_thread_id));
  if (data.caption) form.append('caption', String(data.caption));
  if (data.parse_mode === 'HTML') form.append('parse_mode','HTML');
  if (data.disable_notification === true) form.append('disable_notification', 'true');
  if (method === 'sendVideo') {
    for (const key of ['width', 'height', 'duration']) if (Number.isSafeInteger(data[key]) && data[key] > 0) form.append(key, String(data[key]));
    if (data.supports_streaming === true) form.append('supports_streaming', 'true');
  }
  if (method === 'sendDocument' && data.disable_content_type_detection === true) form.append('disable_content_type_detection', 'true');
  if (method === 'sendVideo' || method === 'sendDocument') {
    if (typeof data.thumbnail === 'string' && data.thumbnail.length <= 280 * 1024) form.append('thumbnail', new Blob([Buffer.from(data.thumbnail, 'base64')], { type: 'image/jpeg' }), 'thumb.jpg');
  }
  if (method === 'sendVoice') {
    if (Number.isSafeInteger(data.duration) && data.duration > 0) form.append('duration', String(data.duration));
    if (data.reply_parameters) form.append('reply_parameters', JSON.stringify(data.reply_parameters));
  }
  form.append(method === 'sendPhoto' ? 'photo' : method === 'sendVideo' ? 'video' : method === 'sendVoice' ? 'voice' : 'document', new Blob([bytes]), path.basename(data.filename));
  return form;
}
