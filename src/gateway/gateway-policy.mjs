// Gateway requests are not trusted merely because they arrived over IPC:
// a worker executes arbitrary code for its owner, so every request is scoped here.
const CHAT_METHODS = new Set([
  'sendMessage', 'sendRichMessage', 'sendChatAction', 'editMessageText', 'editMessageReplyMarkup', 'deleteMessage',
  'sendDocument', 'sendPhoto', 'sendVideo', 'sendVoice', 'getChat',
]);
const ADMIN_TOPIC_METHODS = new Set([
  'createForumTopic', 'closeForumTopic', 'reopenForumTopic', 'deleteForumTopic', 'pinChatMessage',
]);

export function authorizeWorkerRequest(userId, method, payload, allowedFiles, allowedCallbacks, allowedPaths, adminChats = null) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  if (method === 'getMe') return !!adminChats && Object.keys(payload).length === 0;
  if (CHAT_METHODS.has(method) || ADMIN_TOPIC_METHODS.has(method)) {
    if ('inline_message_id' in payload || 'business_connection_id' in payload || 'direct_messages_topic_id' in payload) return false;
    const chatId = payload.chat_id;
    if (!Number.isSafeInteger(chatId)) return false;
    if (ADMIN_TOPIC_METHODS.has(method)) return adminChats?.has(chatId) === true;
    if (chatId !== userId && !(adminChats?.has(chatId))) return false;
    if (payload.message_thread_id != null && !adminChats?.has(chatId)) return false;
    // A reply may quote a message from ANOTHER chat (Bot API 7.0 external_reply): that would leak other users' chats.
    const reply = payload.reply_parameters;
    if (reply != null && (typeof reply !== 'object' || Array.isArray(reply) || (reply.chat_id != null && reply.chat_id !== chatId))) return false;
    return true;
  }
  if (method === 'answerCallbackQuery') {
    return typeof payload.callback_query_id === 'string' && allowedCallbacks.has(payload.callback_query_id);
  }
  if (method === 'getFile') return typeof payload.file_id === 'string' && allowedFiles.has(payload.file_id);
  if (method === 'downloadFile') return typeof payload.file_path === 'string' && allowedPaths.has(payload.file_path);
  return false;
}

export function collectFileIds(message) {
  const ids = [];
  for (const file of [...(message.photo || []), message.voice, message.voice_note, message.audio, message.document, message.video, message.video_note, message.animation]) {
    if (typeof file?.file_id === 'string') ids.push(file.file_id);
  }
  for (const block of message.rich_message?.blocks || message.blocks || message.items || []) {
    ids.push(...collectFileIds(block));
  }
  return ids;
}

// Recovery of the trusted admin state only. Client state is writable by the
// tenant and must never add entries to the gateway's inbound file allowlist.
export function recoveredOwnerVoiceIds(entries, ownerId, admin) {
  if (!admin) return [];
  const ids = new Set();
  for (const entry of entries) {
    for (const task of [entry.active, entry.steer, ...(entry.queued || [])]) {
      const id = task?.telegramVoice?.fileId;
      if (task?.voiceSenderId === ownerId && typeof id === 'string' && id.length > 0) ids.add(id);
    }
  }
  return [...ids].slice(-2000);
}

export function recoveryEntries(state, admin) {
  return [
    ...(state.orchestra?.enabled ? [{ active: { chatId: state.orchestra.chatId } }] : []),
    ...Object.values(state.deploymentWatches || {}).map(w => ({ active: { chatId: w.chatId } })),
    ...Object.values(state.jobs || {}).filter((entry) => entry?.active || entry?.steer || entry?.queued?.length),
    ...Object.values(state.loops || {}).map((loop) => ({ active: { chatId: loop.chatId } })),
    ...(admin && state.vastSession?.phase === 'starting'
      ? [{ active: { chatId: state.vastSession.chatId } }] : []),
    ...(admin && state.secretInput?.chatId
      ? [{ active: { chatId: state.secretInput.chatId } }] : []),
  ];
}
