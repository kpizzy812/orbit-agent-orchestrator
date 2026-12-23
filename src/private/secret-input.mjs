// Owner-only Settings screens (Vast & Hugging Face keys, voice keys) and the one-time secret input guard.
// Runs before logs, batches, commands, history, queues and agents. Protects against leaks on
// timeout and bot restart by keeping a short fail-closed quarantine in persisted state (metadata only,
// never a secret value) and immediately deleting any caught message even on error.
import { t } from '../i18n.mjs';
import { KEY_BY_SHORT, SHORT_BY_KEY, keyLabel, normalizeKeyName } from './vast-keys.mjs';

export const DEFAULT_INPUT_TIMEOUT_MS = 2 * 60_000;
export const DEFAULT_LEAK_GUARD_MS = 10 * 60_000;

const html = text => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const isForwardedMessage = msg => Boolean(
  msg && (msg.forward_origin || msg.forward_date || msg.forward_from || msg.forward_from_chat || msg.forward_sender_name || msg.via_bot)
);

function secureFormUrl(tmaUrl) {
  if (!tmaUrl || !/^https:\/\//.test(String(tmaUrl))) return '';
  return `${String(tmaUrl).replace(/\/+$/, '')}/keys.html`;
}

export function createSecretInput({
  state,
  saveNow = () => {},
  store,
  ownerId,
  isTrusted = false,
  tmaUrl = '',
  deleteMessage,
  notify,
  vastRunning = () => false,
  log = () => {},
  now = Date.now,
  setTimer = (fn, ms) => { const id = setTimeout(fn, ms); id.unref?.(); return id; },
  clearTimer = id => clearTimeout(id),
  timeoutMs = DEFAULT_INPUT_TIMEOUT_MS,
  guardMs = DEFAULT_LEAK_GUARD_MS,
  voice = null, // createVoiceSetup(): the owner's own speech keys, available without server administrator rights
} = {}) {
  let expireTimer = null;
  let guardTimer = null;
  let inFlight = null; // { key, threadId } while a caught message is being processed
  const enabled = isTrusted || Boolean(voice);
  const isVoice = key => Boolean(voice?.key(key));
  const resolveKey = name => voice?.key(name) || (isTrusted ? normalizeKeyName(name) : null);
  const fallbackKey = isTrusted ? 'VAST_API_KEY' : 'STT_API_KEY';
  const labelOf = key => isVoice(key) ? voice.label(key) : keyLabel(key);

  function clearTimers() {
    if (expireTimer) { clearTimer(expireTimer); expireTimer = null; }
    if (guardTimer) { clearTimer(guardTimer); guardTimer = null; }
  }

  // The owner's own private chat with the bot, any thread of it.
  function isOwnerChat(info) {
    const chat = info?.chat || info;
    const fromId = info?.from?.id ?? info?.userId ?? ownerId;
    const chatId = chat?.id ?? info?.chatId;
    const chatType = chat?.type ?? info?.chatType;
    return fromId === ownerId && chatType === 'private' && chatId === ownerId;
  }
  const isOwnerPrivate = info => isTrusted && isOwnerChat(info) && !info?.threadId;

  function currentRecord() {
    const rec = state.secretInput;
    if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return null;
    return rec;
  }

  function clearRecord() {
    clearTimers();
    if (state.secretInput != null) {
      state.secretInput = null;
      saveNow();
    }
  }

  function scheduleGuardCleanup(until) {
    if (guardTimer) { clearTimer(guardTimer); guardTimer = null; }
    const wait = Math.max(0, until - now());
    guardTimer = setTimer(() => {
      guardTimer = null;
      const rec = currentRecord();
      if (rec && (rec.status === 'expired' || rec.status === 'interrupted') && now() >= rec.guardUntil) {
        state.secretInput = null;
        saveNow();
      }
    }, wait);
  }

  function quarantineButtons(key) {
    if (isVoice(key)) {
      return { inline_keyboard: [
        [{ text: t('🔄 Try again'), callback_data: `settings:voice:set:${voice.short(key)}` }],
        [{ text: t('🎙 Voice'), callback_data: 'settings:voice' }],
      ] };
    }
    const short = SHORT_BY_KEY[key] || 'vast';
    const formUrl = secureFormUrl(tmaUrl);
    const rows = [];
    if (formUrl) rows.push([{ text: t('🔒 Secure form (no secret in chat)'), web_app: { url: formUrl } }]);
    rows.push([
      { text: t('🔄 Try again'), callback_data: `settings:keys:set:${short}` },
      { text: t('✅ Resume normal chat'), callback_data: 'settings:keys:resume' },
    ]);
    rows.push([{ text: t('🔑 Keys'), callback_data: 'settings:keys' }]);
    return { inline_keyboard: rows };
  }

  function statusLines(st) {
    if (!st.readable) {
      return [t('⚠️ Protected key storage is unreadable ({code}). Check file permissions on the server.', { code: html(st.errorCode || 'EIO') })];
    }
    return [
      t('• <code>VAST_API_KEY</code>: {state}', { state: st.vast ? t('✅ configured') : t('⚪ not configured') }),
      t('• <code>HF_TOKEN</code>: {state}', { state: st.hf ? t('✅ configured (optional)') : t('⚪ not configured (optional)') }),
    ];
  }

  function settingsMenu(ctx) {
    if (!enabled) {
      return { text: t('Settings are available to the administrator only.'), reply_markup: { inline_keyboard: [[{ text: t('⬅️ Menu'), callback_data: 'menu' }]] } };
    }
    const inPrivate = isOwnerPrivate(ctx);
    const lines = [
      t('⚙️ <b>Settings</b>'),
      '',
    ];
    if (voice) {
      lines.push(t('🎙 <b>Voice</b>'), ...voice.statusLines(), ...(isOwnerChat(ctx) ? [] : [t('Voice keys are entered in the private chat with the bot.')]));
      if (isTrusted) lines.push('');
    }
    if (!isTrusted) {
      // Server keys and the private contour belong to the administrator.
    } else if (inPrivate) {
      const st = store.status();
      lines.push(t('🔑 <b>Vast &amp; Hugging Face keys</b>'));
      lines.push(...statusLines(st));
    } else {
      lines.push(t('🔑 Vast &amp; Hugging Face keys can only be viewed and configured in a private chat with the bot.'));
    }
    const rows = [];
    if (voice && isOwnerChat(ctx)) rows.push([{ text: t('🎙 Voice'), callback_data: 'settings:voice' }]);
    if (inPrivate) rows.push([{ text: t('🔑 Vast & Hugging Face keys'), callback_data: 'settings:keys' }]);
    if (isTrusted) rows.push([{ text: t('🔒 Private contour'), callback_data: 'priv:menu' }]);
    rows.push([{ text: t('⬅️ Menu'), callback_data: 'menu' }]);
    return { text: lines.join('\n'), reply_markup: { inline_keyboard: rows } };
  }

  function keysMenu(ctx) {
    if (!isTrusted) {
      return { text: t('Private keys are available to the administrator only.'), reply_markup: { inline_keyboard: [[{ text: t('⬅️ Menu'), callback_data: 'menu' }]] } };
    }
    if (!isOwnerPrivate(ctx)) {
      return {
        text: t('🔒 Vast and Hugging Face keys can only be viewed and configured in a private chat with the bot.'),
        reply_markup: { inline_keyboard: [[{ text: t('⬅️ Settings'), callback_data: 'settings:menu' }, { text: t('⬅️ Menu'), callback_data: 'menu' }]] },
      };
    }
    const st = store.status();
    const rec = currentRecord();
    const formUrl = secureFormUrl(tmaUrl);
    const lines = [
      t('🔑 <b>Vast &amp; Hugging Face keys</b>'),
      '',
      ...statusLines(st),
      '',
      t('Values are never shown here, logged, or passed to agents. Keys are stored in the server protected env file (mode 0600) for the Vast gateway.'),
    ];
    if (formUrl) {
      lines.push(t('Recommended: use the secure Mini App form so the secret never enters the Telegram chat.'));
    }
    if (rec && isVoice(rec.key)) {
      // A pending voice key has its own screen.
    } else if (rec?.status === 'armed' && now() < rec.expiresAt) {
      const sec = Math.max(1, Math.ceil((rec.expiresAt - now()) / 1000));
      lines.push('', t('⏳ Waiting for one-time input of {label} ({seconds}s left).', { label: html(keyLabel(rec.key)), seconds: sec }));
    } else if (rec?.status === 'expired' || rec?.status === 'interrupted') {
      lines.push('', t('🛡 Leak guard is active after an unfinished key input. Tap "Resume normal chat" before sending ordinary messages.'));
    }
    const rows = [];
    if (formUrl) rows.push([{ text: t('🔒 Secure form (no secret in chat)'), web_app: { url: formUrl } }]);
    rows.push([
      { text: st.vast ? t('🔄 Update Vast key') : t('➕ Set Vast key'), callback_data: 'settings:keys:set:vast' },
      { text: st.hf ? t('🔄 Update HF token') : t('➕ Set HF token'), callback_data: 'settings:keys:set:hf' },
    ]);
    const delRow = [];
    if (st.vast) delRow.push({ text: t('🗑 Remove Vast key'), callback_data: 'settings:keys:del:vast' });
    if (st.hf) delRow.push({ text: t('🗑 Remove HF token'), callback_data: 'settings:keys:del:hf' });
    if (delRow.length) rows.push(delRow);
    if (rec?.status === 'armed') {
      rows.push([{ text: t('❌ Cancel key input'), callback_data: 'settings:keys:cancel' }]);
    } else if (rec?.status === 'expired' || rec?.status === 'interrupted') {
      rows.push([{ text: t('✅ Resume normal chat'), callback_data: 'settings:keys:resume' }]);
    }
    rows.push([{ text: t('⬅️ Settings'), callback_data: 'settings:menu' }, { text: t('⬅️ Menu'), callback_data: 'menu' }]);
    return { text: lines.join('\n'), reply_markup: { inline_keyboard: rows } };
  }

  function promptPayload(key) {
    const label = keyLabel(key);
    const seconds = Math.max(1, Math.round(timeoutMs / 1000));
    const formUrl = secureFormUrl(tmaUrl);
    const lines = [
      t('🔑 <b>One-time input: {label}</b>', { label: html(label) }),
      '',
      t('Send the key in your next message in this private chat within {seconds}s.', { seconds }),
      t('The message will be deleted immediately before logs, history, queues or agents — even if validation or saving fails.'),
      t('Send /cancel or tap Cancel below to abort.'),
    ];
    if (formUrl) {
      lines.push('', t('Tip: you can use the secure Mini App form instead so the key never passes through Telegram chat.'));
    }
    const rows = [];
    if (formUrl) rows.push([{ text: t('🔒 Secure form (no secret in chat)'), web_app: { url: formUrl } }]);
    rows.push([{ text: t('❌ Cancel'), callback_data: 'settings:keys:cancel' }]);
    return { text: lines.join('\n'), reply_markup: { inline_keyboard: rows } };
  }

  function onTimeout() {
    expireTimer = null;
    const rec = currentRecord();
    if (!rec || rec.status !== 'armed') return;
    const until = now() + guardMs;
    state.secretInput = { ...rec, status: 'expired', guardUntil: until };
    saveNow();
    scheduleGuardCleanup(until);
    if (notify) {
      void Promise.resolve(notify(
        ownerId,
        Number(rec.threadId) || 0,
        isVoice(rec.key) ? t('⏱ I stopped waiting for: {label}. Tap "Try again" when you have the key.', { label: html(labelOf(rec.key)) }) : t('⏱ Input for {label} timed out. To prevent an accidental leak, your next message in this private chat will be deleted and blocked from agents until you resume normal chat or start again.', { label: html(keyLabel(rec.key)) }),
        { parse_mode: 'HTML', reply_markup: quarantineButtons(rec.key) }
      )).catch(() => {});
    }
  }

  function arm(keyOrShort, ctx) {
    const key = resolveKey(keyOrShort);
    if (!isTrusted && !key) return { ok: false, toast: t('Private keys are available to the administrator only.') };
    if (!(isVoice(key) ? isOwnerChat(ctx) : isOwnerPrivate(ctx))) return { ok: false, toast: t('Keys can only be entered in a private chat with the bot.') };
    if (!key) return { ok: false, toast: t('Unknown key.') };
    clearTimers();
    const armedAt = now();
    const waitMs = isVoice(key) ? voice.timeoutMs : timeoutMs;
    const expiresAt = armedAt + waitMs;
    state.secretInput = {
      key,
      chatId: ownerId,
      status: 'armed',
      armedAt,
      expiresAt,
      guardUntil: expiresAt + guardMs,
      ...(ctx?.threadId ? { threadId: ctx.threadId } : {}),
    };
    saveNow();
    expireTimer = setTimer(onTimeout, waitMs);
    return { ok: true, key, payload: isVoice(key) ? voice.prompt(key) : promptPayload(key) };
  }

  function onBoot() {
    if (!enabled) return;
    const rec = state.secretInput;
    if (rec == null) return;
    if (typeof rec !== 'object' || Array.isArray(rec)) {
      const until = now() + guardMs;
      state.secretInput = { key: fallbackKey, chatId: ownerId, status: 'interrupted', armedAt: now(), expiresAt: now(), guardUntil: until };
      saveNow();
      scheduleGuardCleanup(until);
      return;
    }
    const key = resolveKey(rec.key) || fallbackKey;
    if (rec.status === 'armed') {
      const until = now() + guardMs;
      state.secretInput = { ...rec, key, chatId: ownerId, status: 'interrupted', guardUntil: until };
      saveNow();
      scheduleGuardCleanup(until);
      if (notify) {
        void Promise.resolve(notify(
          ownerId,
          Number(rec.threadId) || 0,
          isVoice(key) ? t('🔄 The bot restarted while waiting for: {label}. Tap "Try again" and send it once more.', { label: html(labelOf(key)) }) : t('🔄 The bot restarted while input for {label} was active. Input was cancelled for safety; your next message in this private chat will be deleted and blocked from agents until you resume normal chat or start again.', { label: html(keyLabel(key)) }),
          { parse_mode: 'HTML', reply_markup: quarantineButtons(key) }
        )).catch(() => {});
      }
      return;
    }
    if (rec.status === 'expired' || rec.status === 'interrupted') {
      const until = Number(rec.guardUntil) || 0;
      if (now() < until) {
        scheduleGuardCleanup(until);
      } else {
        state.secretInput = null;
        saveNow();
      }
      return;
    }
    // Unknown status: fail closed with a short quarantine.
    const until = now() + guardMs;
    state.secretInput = { key, chatId: ownerId, status: 'interrupted', armedAt: now(), expiresAt: now(), guardUntil: until };
    saveNow();
    scheduleGuardCleanup(until);
  }

  async function safeDelete(chatId, messageId) {
    if (!deleteMessage || messageId == null) return false;
    try {
      await deleteMessage(chatId, messageId);
      return true;
    } catch {
      return false;
    }
  }

  async function interceptMessage(msg) {
    if (!enabled) return false;
    const threadId = msg?.is_topic_message && msg.message_thread_id > 1 ? msg.message_thread_id : 0;
    const unasked = !inFlight && !currentRecord() ? voice?.unasked(msg) : null;
    const rec = currentRecord() || (unasked ? { key: unasked, status: 'armed', expiresAt: Infinity, threadId } : null);
    if (!inFlight && !rec) return false;
    const pending = rec || inFlight;
    if (!isOwnerChat({ chat: msg?.chat, from: msg?.from }) || threadId !== (Number(pending.threadId) || 0)) return false;
    // While a voice key is awaited, only messages that can contain one are caught; the owner may keep chatting.
    if (isVoice(pending.key) && !/^\/cancel(?:@|$)/i.test(msg.text?.trim() || '') && !voice.captures(msg)) return false;
    // Ignore Telegram service updates so they do not consume a one-time arm.
    if (!msg.text && !msg.caption && !msg.voice && !msg.audio && !msg.photo && !msg.document &&
        !msg.video && !msg.video_note && !msg.animation && !msg.sticker) return false;

    const chatId = msg.chat.id;
    const msgId = msg.message_id;

    if (inFlight) {
      const deleted = await safeDelete(chatId, msgId);
      const text = deleted
        ? t('⏳ Another key input is still being processed. Your extra message was deleted and was not saved or sent to any agent.')
        : t('⚠️ <b>Could not delete your message from the chat.</b> Delete it manually right now. Nothing was saved or sent to any agent.');
      await notify(chatId, threadId, text, { parse_mode: 'HTML' }).catch(() => {});
      return true;
    }

    if ((rec.status === 'expired' || rec.status === 'interrupted') && now() >= (Number(rec.guardUntil) || 0)) {
      clearRecord();
      return false;
    }

    const textRaw = typeof msg.text === 'string' ? msg.text : '';
    if (!isForwardedMessage(msg) && /^\/cancel(?:@[A-Za-z0-9_]+)?$/i.test(textRaw.trim())) {
      clearRecord();
      await notify(chatId, threadId, t('✅ Key input cancelled. Normal chat resumed.'), {
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: [[isVoice(rec.key) ? { text: t('🎙 Voice'), callback_data: 'settings:voice' } : { text: t('🔑 Keys'), callback_data: 'settings:keys' }, { text: t('⬅️ Menu'), callback_data: 'menu' }]] },
      }).catch(() => {});
      return true;
    }

    // Claim and disarm synchronously BEFORE the first await so concurrent messages cannot race
    // and the one-time slot is always consumed on the first attempt.
    const key = resolveKey(rec.key) || fallbackKey;
    const effectiveStatus = rec.status === 'armed' && now() >= rec.expiresAt ? 'expired' : rec.status;
    clearTimers();
    state.secretInput = null;
    saveNow();
    inFlight = { key, threadId };

    try {
      // Immediate auto-deletion first, even on timeout, restart, invalid input, or storage error.
      const deleted = await safeDelete(chatId, msgId);
      const deleteWarn = deleted
        ? ''
        : t('⚠️ <b>Warning: could not delete your message from the chat.</b> Delete it manually right now (and consider rotating the key).') + '\n\n';

      if (effectiveStatus === 'expired') {
        await notify(
          chatId,
          threadId,
          `${deleteWarn}${deleted
            ? t('⏱ Key input for {label} had already timed out. Your message was deleted and was not saved or sent to any agent.', { label: html(labelOf(key)) })
            : t('⏱ Key input for {label} had already timed out. Nothing was saved or sent to any agent.', { label: html(labelOf(key)) })}`,
          { parse_mode: 'HTML', reply_markup: quarantineButtons(key) }
        ).catch(() => {});
        return true;
      }

      if (effectiveStatus === 'interrupted') {
        await notify(
          chatId,
          threadId,
          `${deleteWarn}${deleted
            ? t('🔄 Key input for {label} was cancelled by a bot restart. Your message was deleted and was not saved or sent to any agent.', { label: html(labelOf(key)) })
            : t('🔄 Key input for {label} was cancelled by a bot restart. Nothing was saved or sent to any agent.', { label: html(labelOf(key)) })}`,
          { parse_mode: 'HTML', reply_markup: quarantineButtons(key) }
        ).catch(() => {});
        return true;
      }

      if (!deleted) {
        await notify(
          chatId,
          threadId,
          `${deleteWarn}${t('The key was not saved. Tap below to try again after deleting the message.')}`,
          { parse_mode: 'HTML', reply_markup: quarantineButtons(key) }
        ).catch(() => {});
        return true;
      }

      if (isForwardedMessage(msg) || typeof msg.text !== 'string' || !msg.text.trim()) {
        await notify(
          chatId,
          threadId,
          t('❌ Expected a plain single-line text key (not media or a forwarded message). Your message was deleted and nothing was saved.'),
          { parse_mode: 'HTML', reply_markup: quarantineButtons(key) }
        ).catch(() => {});
        return true;
      }

      const candidate = msg.text.trim();
      if (isVoice(key)) {
        await notify(chatId, threadId, t('🔑 Got it, your message is deleted. Checking the key…')).catch(() => {});
        const result = await voice.save(key, candidate);
        log({ event: result.ok ? 'voice_keys.updated' : 'voice_keys.refused', key, ...(result.ok ? {} : { code: result.code }) });
        await notify(chatId, threadId, result.text, { parse_mode: 'HTML', reply_markup: result.ok ? voice.menu().reply_markup : quarantineButtons(key) }).catch(() => {});
        return true;
      }
      const check = store.validate(key, candidate);
      if (!check.ok) {
        await notify(
          chatId,
          threadId,
          t('❌ Invalid key format. Expected a single line of 8–512 characters (letters, digits, ., _, -; no spaces or slashes). Your message was deleted and nothing was saved.'),
          { parse_mode: 'HTML', reply_markup: quarantineButtons(key) }
        ).catch(() => {});
        return true;
      }

      let nextStatus;
      try {
        nextStatus = store.set(key, candidate);
      } catch (err) {
        log({ event: 'vast_keys.save_failed', key, code: err?.code || 'EIO' });
        await notify(
          chatId,
          threadId,
          t('❌ Could not save {label} to protected storage ({code}). Your message was deleted and nothing was sent to any agent.', { label: html(labelOf(key)), code: html(err?.code || 'EIO') }),
          { parse_mode: 'HTML', reply_markup: quarantineButtons(key) }
        ).catch(() => {});
        return true;
      }

      log({ event: 'vast_keys.updated', key, source: 'telegram' });
      const restartNote = vastRunning()
        ? '\n' + t('Vast is currently running — the updated key will take effect on the next Vast start.')
        : '';
      const confirmation = [
        t('✅ {label} saved to protected storage. Your message was deleted.', { label: html(labelOf(key)) }),
        '',
        ...statusLines(nextStatus),
        restartNote,
      ].filter(Boolean).join('\n');
      const menu = keysMenu({ chat: { id: ownerId, type: 'private' }, from: { id: ownerId }, threadId: 0 });
      await notify(chatId, threadId, confirmation, { parse_mode: 'HTML', reply_markup: menu.reply_markup }).catch(() => {});
      return true;
    } finally {
      inFlight = null;
    }
  }

  function voiceMenu() {
    const rec = currentRecord();
    const own = rec && isVoice(rec.key) ? rec : null;
    return voice.menu({ waiting: own?.status === 'armed' ? own.key : '', guard: Boolean(own && own.status !== 'armed') });
  }

  function actVoice(ctx, data) {
    if (!isOwnerChat(ctx)) return { toast: t('Keys can only be managed in a private chat with the bot.') };
    const [, , action, short] = data.split(':');
    if (!action) return { payload: voiceMenu() };
    if (action === 'cancel' || action === 'resume') {
      const had = Boolean(currentRecord());
      clearRecord();
      return { toast: had ? t('Key input cancelled') : t('Normal chat is active'), payload: voiceMenu() };
    }
    const key = voice.key(short);
    if (!key) return { toast: t('Unknown key.'), payload: voiceMenu() };
    if (action === 'set') {
      const armed = arm(key, ctx);
      return armed.ok ? { toast: t('Waiting for {label}', { label: labelOf(key) }), payload: armed.payload } : { toast: armed.toast };
    }
    if (action !== 'del') return { toast: t('Unknown action') };
    clearRecord();
    try {
      voice.remove(key);
      log({ event: 'voice_keys.cleared', key });
      return { toast: t('{label} removed', { label: labelOf(key) }), payload: voiceMenu() };
    } catch (err) {
      return { toast: t('Could not remove key ({code})', { code: err?.code || 'EIO' }), payload: voiceMenu() };
    }
  }

  async function act(ctx, data) {
    if (!enabled) {
      return { toast: t('Settings are available to the administrator only.'), then: 'none' };
    }
    if (data === 'settings:menu') {
      if (isOwnerChat(ctx) && currentRecord()?.status === 'armed') clearRecord();
      return { payload: settingsMenu(ctx) };
    }
    if (voice && /^settings:voice(?::|$)/.test(data)) return actVoice(ctx, data);
    if (!isTrusted) {
      return { toast: t('Settings are available to the administrator only.'), then: 'none' };
    }
    if (!isOwnerPrivate(ctx)) {
      return { toast: t('Keys can only be managed in a private chat with the bot.'), payload: settingsMenu(ctx) };
    }
    if (data === 'settings:keys') {
      if (currentRecord()?.status === 'armed') clearRecord();
      return { payload: keysMenu(ctx) };
    }
    if (data === 'settings:keys:cancel' || data === 'settings:keys:resume') {
      const had = Boolean(currentRecord());
      clearRecord();
      return {
        toast: had ? t('Key input cancelled') : t('Normal chat is active'),
        payload: keysMenu(ctx),
      };
    }
    if (data.startsWith('settings:keys:set:')) {
      const short = data.slice('settings:keys:set:'.length);
      const armed = arm(short, ctx);
      if (!armed.ok) return { toast: armed.toast, payload: keysMenu(ctx) };
      return { toast: t('Waiting for {label}', { label: keyLabel(armed.key) }), payload: armed.payload };
    }
    if (data.startsWith('settings:keys:del:')) {
      const short = data.slice('settings:keys:del:'.length);
      const key = KEY_BY_SHORT[short];
      if (!key) return { toast: t('Unknown key.'), payload: keysMenu(ctx) };
      clearRecord();
      try {
        store.clear(key);
        log({ event: 'vast_keys.cleared', key, source: 'telegram' });
        return { toast: t('{label} removed', { label: keyLabel(key) }), payload: keysMenu(ctx) };
      } catch (err) {
        log({ event: 'vast_keys.clear_failed', key, code: err?.code || 'EIO' });
        return { toast: t('Could not remove key ({code})', { code: err?.code || 'EIO' }), payload: keysMenu(ctx) };
      }
    }
    return { toast: t('Unknown action'), then: 'none' };
  }

  function clearActiveForKey(key) {
    const rec = currentRecord();
    if (rec && (!key || rec.key === key)) clearRecord();
  }

  function close() {
    clearTimers();
  }

  return {
    settingsMenu,
    keysMenu,
    voiceMenu,
    arm,
    cancel: clearRecord,
    clearActiveForKey,
    onBoot,
    interceptMessage,
    act,
    close,
  };
}
