// Buttons for the CLI's own questions and permission requests (the protocol side is src/agents/cli-prompts.mjs).
// A tap or a reply to the card answers the run that is waiting, so the same session goes on.
// Only the owner, in the same chat, on the same message, once. A card that is closed, unknown or left from before a restart
// answers nothing and loses its buttons.
// This is not an ORBIT approval of an outward action: it only decides what the CLI asked for in this run.
//
// Wiring (bot.mjs):
//   const promptDesk = createPromptDesk({ owner: OWNER_ID, tg, send: tgSend });
//   start of a run, before the spawn and only when the owner talks to this session (not background, delegated, voice, /loop):
//     asks = promptDesk.session({ chatId, threadId, replyTo, label, title, jobKey, projectKey, agentId, write, onCard, onChange });
//     args.push(...promptArgs(args));
//     write(object) throws when the stdin is closed; onCard(messageId) records the reply route, so a reply to a closed card
//     continues the session; onChange(openCount) sets the status line.
//   each stdout line:    if (asks?.feed(line)) continue;           process closed:  asks?.close();
//   handleCallback:      if (data.startsWith('pr:')) return answer(await promptDesk.tap(cq));
//   handleMessage:       if (await promptDesk.reply(msg)) return;   (after the filters of secrets, onboarding and forwarded messages)
//   inbox.mjs:           a "prompts" source next to "pauses": rows of promptDesk.list(), counted as "needs you"
//   onboarding.test.mjs: its handler sandbox needs a promptDesk stub
// test/prompt-card.test.mjs has a test of the real bot process that switches itself on after the wiring.
import { t } from '../i18n.mjs';
import { createCliPrompts, PROMPT_TIMEOUT_MS } from '../agents/cli-prompts.mjs';

const TEXT_MAX = 3500, DETAIL_HEAD = 1500, DETAIL_TAIL = 700, BUTTON_MAX = 60;
const DATA = /^pr:([a-f0-9]{12}):(\d{1,2}|ok|a|s|d)$/;

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
// Characters that hide or reorder text would let a command look like another one: they are shown as codes.
const visible = (s) => String(s ?? '').replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u200B\u200C\u200E\u200F\u2028-\u202E\u2060-\u2069\uFEFF\u{E0000}-\u{E007F}]/gu,
  (c) => `\\u{${c.codePointAt(0).toString(16)}}`);
const whole = (s) => s.replace(/[\uD800-\uDBFF]$/, '').replace(/^[\uDC00-\uDFFF]/, '');
const clip = (s, max) => { const x = visible(s).trim(); return x.length > max ? `${whole(x.slice(0, max - 1)).trimEnd()}…` : x; };
const line = (s, max) => clip(String(s ?? '').replace(/\s+/g, ' '), max);

// The tool input as a person reads it: the command itself, else "key: value" lines. The model's own description is kept apart.
export function describeInput(tool, input) {
  const { description, ...rest } = input;
  const note = tool === 'Bash' && typeof description === 'string' ? description : '';
  const entries = Object.entries(note ? rest : input);
  const value = (v) => (typeof v === 'string' ? v : JSON.stringify(v));
  const main = tool === 'Bash' ? 'command' : tool === 'ExitPlanMode' ? 'plan' : '';
  const body = entries.sort(([a], [b]) => (b === main) - (a === main)).map(([k, v]) => (k === main ? value(v) : `${k}: ${value(v)}`)).join('\n');
  const full = visible(body);
  const hidden = full.length - DETAIL_HEAD - DETAIL_TAIL;
  if (hidden <= 0) return { text: full, hidden: 0, note };
  return { text: `${whole(full.slice(0, DETAIL_HEAD))}\n… ${t('{n} characters are not shown', { n: hidden })} …\n${whole(full.slice(-DETAIL_TAIL))}`, hidden, note };
}

function heading(card) {
  const { prompt, ctx } = card;
  const where = [ctx.label && `<b>${esc(line(ctx.label, 60))}</b>`, ctx.title && esc(line(ctx.title, 80))].filter(Boolean).join(' · ');
  return `${prompt.kind === 'question' ? '❓' : '🔑'} ${where}`.trim();
}

function body(card) {
  const { prompt } = card;
  if (prompt.kind === 'permission') {
    const { text, hidden, note } = describeInput(prompt.tool, prompt.input);
    return [
      t('<b>The agent asks to use: {tool}</b>', { tool: esc(line(prompt.tool, 100)) }),
      text ? `<pre>${esc(text)}</pre>` : '',
      hidden ? t('⚠️ The request is long, a part of it is not shown.') : '',
      note ? t('Agent\'s note: {note}', { note: `<i>${esc(line(note, 200))}</i>` }) : '',
      prompt.reason ? t('Why it asks: {reason}', { reason: `<i>${esc(line(prompt.reason, 200))}</i>` }) : '',
      prompt.rules.length ? t('"Until the task ends" covers: {rules}', { rules: prompt.rules.map((r) => `<code>${esc(line(r, 150))}</code>`).slice(0, 4).join(', ') }) : '',
    ].filter(Boolean).join('\n');
  }
  const head = [prompt.of > 1 ? t('Question {n} of {total}', { n: prompt.step, total: prompt.of }) : '', prompt.header && esc(line(prompt.header, 60))].filter(Boolean).join(' · ');
  const draw = (detail) => [head && `<i>${head}</i>`, `<b>${esc(clip(prompt.text, 1200))}</b>`,
    prompt.options.map((o, i) => `${i + 1}. ${esc(line(o.label, 90))}${detail && o.description ? ` — <i>${esc(line(o.description, detail))}</i>` : ''}`).join('\n')].filter(Boolean).join('\n\n');
  return [300, 80].map(draw).find((x) => x.replace(/<[^>]+>/g, '').length < TEXT_MAX - 400) || draw(0);
}

// More rules than the card shows would be allowed unseen, and so would the hidden part of a long request.
const sessionOffered = ({ prompt }) => prompt.rules.length > 0 && prompt.rules.length <= 4 && prompt.rules.every((r) => visible(r).length <= 150)
  && !describeInput(prompt.tool, prompt.input).hidden;

function keyboard(card) {
  const { prompt, picked } = card, key = (action) => `pr:${prompt.id}:${action}`;
  if (prompt.kind === 'permission') {
    return [[{ text: t('✅ Allow once'), callback_data: key('a') }, { text: t('⛔ Deny'), callback_data: key('d') }],
      ...(sessionOffered(card) ? [[{ text: t('✅ Until the task ends'), callback_data: key('s') }]] : [])];
  }
  const rows = prompt.options.map((o, i) => [{ text: line(`${prompt.multi ? (picked.has(i) ? '☑️ ' : '▫️ ') : ''}${i + 1}. ${o.label}`, BUTTON_MAX), callback_data: key(i) }]);
  if (prompt.multi && rows.length) rows.push([{ text: t('✓ Send the choice ({n})', { n: picked.size }), callback_data: key('ok') }]);
  return rows;
}

function ending({ outcome, answer = '' }, question) {
  switch (outcome) {
    case 'answered': return t('✅ Your answer: {answer}', { answer: `<b>${esc(clip(answer, 500))}</b>` });
    case 'allowed': return t('✅ Allowed once');
    case 'allowed-session': return t('✅ Allowed until the task ends');
    case 'denied': return answer ? t('⛔ Not allowed. Your message to the agent: {answer}', { answer: `<i>${esc(clip(answer, 500))}</i>` }) : t('⛔ Not allowed');
    case 'timeout': return question ? t('⌛ No answer in time, the agent goes on without it. Reply to this message to answer later.') : t('⌛ No answer in time: not allowed.');
    case 'cancelled': return t('▫️ The agent no longer needs an answer.');
    default: return question ? t('▫️ The run ended before an answer.') : t('▫️ The run ended before an answer: nothing was allowed.');
  }
}

export function renderPrompt(card, minutes) {
  const parts = [heading(card), body(card)];
  if (card.end) parts.push(ending(card.end, card.prompt.kind === 'question'));
  else {
    const hint = card.prompt.kind === 'question' ? t('Or reply to this message with your own answer.') : t('Reply to this message to deny and say what to do instead.');
    parts.push(`<i>${hint} ${t('Waits {n} min.', { n: minutes })}</i>`);
  }
  return { text: parts.join('\n\n'), reply_markup: { inline_keyboard: card.end ? [] : keyboard(card) } };
}

// tg(method, body) and send(chatId, threadId, html, extra) -> message are the bot's own Telegram calls.
export function createPromptDesk({ owner, tg, send, timeoutMs = PROMPT_TIMEOUT_MS, now = Date.now }) {
  const cards = new Map(); // prompt id -> open card
  const minutes = Math.max(1, Math.round(timeoutMs / 60_000));

  const edit = (card) => tg('editMessageText', { chat_id: card.ctx.chatId, message_id: card.messageId, parse_mode: 'HTML', disable_web_page_preview: true, ...renderPrompt(card, minutes) }).catch(() => {});

  // ctx: { chatId, threadId, replyTo, label, title, write(object), onCard(messageId), onChange(openCount), ...fields for list() }
  function session(ctx) {
    const changed = () => { try { ctx.onChange?.(asks.pending()); } catch { /* the status line is not worth a run */ } };
    const asks = createCliPrompts({
      timeoutMs,
      write: ctx.write,
      async onOpen(prompt) {
        const card = { prompt, ctx, answer: asks.answer, picked: new Set(), messageId: null, at: now(), end: null };
        cards.set(prompt.id, card);
        changed();
        const p = renderPrompt(card, minutes);
        const sent = await send(ctx.chatId, ctx.threadId, p.text, { parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: p.reply_markup,
          ...(ctx.replyTo ? { reply_parameters: { message_id: ctx.replyTo, allow_sending_without_reply: true } } : {}) });
        if (!sent?.message_id) return false;
        card.messageId = sent.message_id;
        ctx.onCard?.(sent.message_id);
        if (card.end) await edit(card); // closed while the message was on its way
        return true;
      },
      onClose(id, end) {
        const card = cards.get(id);
        if (!card) return;
        cards.delete(id);
        card.end = end;
        if (card.messageId) edit(card);
        changed();
      },
    });
    return asks;
  }

  // Returns the toast for answerCallbackQuery.
  async function tap(cq) {
    const [, id, action] = DATA.exec(cq?.data || '') || [];
    const chatId = cq?.message?.chat?.id, messageId = cq?.message?.message_id;
    if (!id || cq.from?.id !== owner) return '';
    const card = cards.get(id);
    if (!card || card.ctx.chatId !== chatId || (card.messageId && card.messageId !== messageId)) {
      if (!card) await tg('editMessageReplyMarkup', { chat_id: chatId, message_id: messageId, reply_markup: { inline_keyboard: [] } }).catch(() => {});
      return t('Already closed. Nothing was sent to the agent.');
    }
    card.messageId = messageId; // the tap may overtake the reply to sendMessage
    const { prompt, picked } = card;
    let reply = null;
    if (prompt.kind === 'permission') {
      if (action === 'a') reply = { allow: true };
      else if (action === 's' && sessionOffered(card)) reply = { allow: true, session: true };
      else if (action === 'd') reply = { allow: false };
    } else if (action === 'ok' && prompt.multi) {
      if (!picked.size) return t('Choose at least one option.');
      reply = { choice: [...picked] };
    } else if (/^\d/.test(action) && prompt.options[Number(action)]) {
      const index = Number(action);
      if (prompt.multi) {
        if (!picked.delete(index)) picked.add(index);
        await tg('editMessageReplyMarkup', { chat_id: chatId, message_id: messageId, reply_markup: { inline_keyboard: keyboard(card) } }).catch(() => {});
        return '';
      }
      reply = { choice: [index] };
    }
    if (!reply) return '';
    return card.answer(id, reply) ? t('Sent to the agent') : t('Already closed. Nothing was sent to the agent.');
  }

  // A text reply to an open card: the owner's own answer, or a refusal with an explanation. true = handled here.
  async function reply(msg) {
    const target = msg?.reply_to_message?.message_id, text = String(msg?.text || '').trim();
    if (!target || !text || text.startsWith('/') || msg.from?.id !== owner) return false;
    const card = [...cards.values()].find((c) => c.messageId === target && c.ctx.chatId === msg.chat?.id);
    if (!card) return false; // an old card: the bot continues the session with an ordinary message
    return card.answer(card.prompt.id, card.prompt.kind === 'question' ? { text } : { allow: false, text });
  }

  // Open prompts for the inbox: they need the owner more than anything else.
  const list = () => [...cards.values()].map(({ prompt, ctx, messageId, at }) => {
    const { write, onCard, onChange, replyTo, ...session } = ctx;
    return { ...session, id: prompt.id, kind: prompt.kind, text: line(prompt.kind === 'question' ? prompt.text : `${prompt.tool}: ${describeInput(prompt.tool, prompt.input).text}`, 300), messageId, at };
  });
  return { session, tap, reply, list };
}
