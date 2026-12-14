import fs from 'node:fs';
import path from 'node:path';

const KEEP = 16;
const hide = text => String(text || '')
  .replace(/\b(?:[a-f0-9]{32}|gsk_[\w-]+)\b/gi, '[hidden]') // Fish reference IDs and Groq keys
  .replace(/(?:Bearer\s+|(?:token|secret|password|api[_-]?key)\s*[:=]\s*)[^\s]+/gi, '[hidden]')
  .replace(/\b\d{6,}:[A-Za-z0-9_-]{30,}\b/g, '[hidden]')
  .replace(/\b(?:sk|ghp|gho|xox[abp])[-_][A-Za-z0-9_-]{16,}\b/g, '[hidden]');
const html = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

// Short dialog window for the fast voice brain plus a quiet Telegram mirror of
// every Siri exchange, so the owner can reread voice conversations later.
export function createVoiceDialog({ state, dataDir, save, send, log = entry => console.error(JSON.stringify(entry)), now = Date.now }) {
  function leaderTail(limit) {
    const conv = state.orchestra?.convId;
    if (!conv) return [];
    const file = path.join(dataDir, 'logs', `${String(conv).replace(/[^a-zA-Z0-9._-]/g, '_')}.jsonl`);
    let fd;
    try {
      fd = fs.openSync(file, 'r');
      const size = fs.fstatSync(fd).size;
      const length = Math.min(size, 16384);
      const buf = Buffer.alloc(length);
      fs.readSync(fd, buf, 0, length, size - length);
      return buf.toString('utf8').split('\n').slice(size > length ? 1 : 0).flatMap(line => {
        try {
          const { role, text, ts } = JSON.parse(line);
          if (!['user', 'assistant'].includes(role) || typeof text !== 'string' || text.startsWith('↪')) return [];
          return [{ role, text, at: Date.parse(ts) || 0 }];
        } catch { return []; }
      }).slice(-limit);
    } catch { return []; }
    finally { if (fd !== undefined) fs.closeSync(fd); }
  }
  function recent(limit = 8) {
    const voice = (state.orchestra?.voiceLog || []).flatMap(e => [
      { role: 'user', text: e.user, at: e.at }, { role: 'assistant', text: e.reply, at: e.at + 1 }]);
    return [...voice, ...leaderTail(limit)].sort((a, b) => a.at - b.at).slice(-limit)
      .map(({ role, text }) => ({ role, text: hide(text).slice(0, 600) }));
  }
  function record(user, reply) {
    const s = state.orchestra;
    if (!s || !user || !reply) return;
    const entry = { at: now(), user: hide(user).slice(0, 1000), reply: hide(reply).slice(0, 1200) };
    s.voiceLog = [...(s.voiceLog || []), entry].slice(-KEEP);
    save();
    if (!s.enabled || !s.chatId) return;
    return Promise.resolve(send(s.chatId, s.threadId || 0, `🎤 <i>${html(entry.user)}</i>\n🤖 ${html(entry.reply)}`,
      { parse_mode: 'HTML', disable_notification: true, link_preview_options: { is_disabled: true } }))
      .catch(error => log({ event: 'voice.mirror.error', error: hide(error?.message || error).slice(0, 200) }));
  }
  return { record, recent };
}
