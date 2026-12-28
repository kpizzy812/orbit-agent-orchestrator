// Now (/now, earlier /inbox): one screen for every session of the owner, sorted by what needs a person.
//   needs you  - approvals, questions an agent ended its reply with, failed runs, pauses that wait for a button
//   working    - running sessions
//   waiting    - accepted tasks that have not started, each with its reason (now.mjs)
//   paused     - sessions held by a subscription limit that come back by themselves
//   results    - finished replies the owner has not reacted to yet
// Telegram does not tell a bot what was read, so "handled" means: the owner wrote to that session, opened the row, or
// pressed the button. The store keeps a short preview only (the full reply is in the chat); nothing here is a permission.
import { t } from '../i18n.mjs';

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
export const INBOX_LIMITS = { keep: 60, keepMs: 3 * DAY, pauseMs: 2 * DAY, attention: 6, working: 8, waiting: 5, results: 6, title: 60, preview: 600, text: 3900, liveGapMs: 20_000 };

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const clip = (s, max) => {
  const text = String(s ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '').trimEnd()}…` : text;
};
const SERVICE_LINE = /^(?:MEMORY|CARD|ORBIT_EVIDENCE|ORBIT_FOLLOWUP|ORBIT_SHOW) ?\{.*\}\s*$/gm;
const LIST_ITEM = /^\s*(?:[-*•]|\d{1,2}[.)]|[a-zA-Z][.)])\s+/;
const plain = (line) => line.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*_`~#>|]/g, '').replace(/\s+/g, ' ').trim();
const readable = (text) => String(text || '').replace(SERVICE_LINE, '').replace(/```[\s\S]*?(?:```|$)/g, '');
const lines = (text) => text.split('\n').map((raw) => ({ item: LIST_ITEM.test(raw), text: plain(raw.replace(LIST_ITEM, '')) })).filter((l) => /[\p{L}\p{N}]/u.test(l.text));
const asks = (line) => /[?\uFF1F\u061F][\s)\]"'\u00BB\u201D\p{Extended_Pictographic}\uFE0F]*$/u.test(line);

// The question an agent ended with, or ''. Language-neutral: the closing line of the reply (or of its summary, the part
// above a '---' line) ends with a question mark; a list of options after the question is skipped.
export function closingQuestion(text) {
  const body = readable(text);
  for (const part of new Set([body, body.split(/^\s*-{3,}\s*$/m)[0]])) {
    const all = lines(part);
    for (let i = all.length - 1; i >= 0; i--) {
      if (asks(all[i].text)) return all[i].text;
      if (!all[i].item) break;
    }
  }
  return '';
}
export function previewOf(text, max = INBOX_LIMITS.preview) {
  return clip(lines(readable(text)).map((l) => l.text).join(' · '), max);
}

export function ageText(at, now) {
  const ms = Math.max(0, now - at);
  if (ms < MINUTE) return t('now');
  if (ms < HOUR) return t('{n}m', { n: Math.floor(ms / MINUTE) });
  if (ms < DAY) return t('{n}h', { n: Math.floor(ms / HOUR) });
  return t('{n}d', { n: Math.floor(ms / DAY) });
}

// A link works only inside a supergroup; a private chat has none (the row is opened by a quote instead).
export function messageLink({ chatId, threadId, messageId }) {
  const s = String(chatId ?? '');
  if (!s.startsWith('-100') || !(messageId || threadId)) return null;
  return `https://t.me/c/${[s.slice(4), threadId > 1 ? threadId : null, messageId].filter(Boolean).join('/')}`;
}

// deps: state (state.inbox is ours), owner (private chat id), jobs/approvals/limits/pauses -> arrays, label(project),
// title(item) -> current session title, alive(item) -> the topic still exists.
export function createInbox({ state, owner, save = () => {}, now = Date.now, jobs = () => [], approvals = () => [], limits = () => [], waiting = () => [],
  pauses = () => [], prompts = () => [], label = (p) => p, title = (x) => x.title, alive = () => true, resetText = () => '', shift = () => '' }) {
  function store() {
    if (!state.inbox || typeof state.inbox !== 'object' || Array.isArray(state.inbox)) state.inbox = {};
    const s = state.inbox;
    s.results = Array.isArray(s.results) ? s.results.filter((r) => r && typeof r === 'object' && Number.isSafeInteger(r.id)) : [];
    if (!Number.isSafeInteger(s.seq) || s.seq < 0) s.seq = s.results.reduce((max, r) => Math.max(max, r.id), 0);
    if (s.live && !Number.isSafeInteger(s.live.messageId)) s.live = null;
    return s;
  }
  // The same session: the conversation when both sides know it, else the queue it runs in.
  const same = (a, b) => (a.convId && b.convId ? a.convId === b.convId : Boolean(a.jobKey) && a.jobKey === b.jobKey);

  // A finished run. kind: 'result' | 'failed'; a reply that ends with a question becomes 'question'.
  function record({ jobKey, convId = null, projectKey, agentId, chatId, threadId = 0, messageId = null, workdir = null, title: name = '', text = '', kind = 'result' }) {
    const s = store(), at = now();
    const question = kind === 'result' ? closingQuestion(text) : '';
    const item = { id: ++s.seq, at, kind: question ? 'question' : kind, jobKey, convId, projectKey, agentId, chatId, threadId: threadId || 0, messageId, workdir,
      title: clip(name, 120), preview: previewOf(text), ...(question ? { question: clip(question, 300) } : {}) };
    s.results = [...s.results.filter((r) => !same(r, item) && at - r.at < INBOX_LIMITS.keepMs), item].slice(-INBOX_LIMITS.keep);
    save();
    return item;
  }
  function drop(match) {
    const s = store(), before = s.results.length;
    s.results = s.results.filter((r) => !match(r));
    if (s.results.length !== before) save();
    return before - s.results.length;
  }
  // The owner wrote to this session: whatever it said before is handled.
  const handled = (session) => drop((r) => same(r, session));
  const get = (id) => store().results.find((r) => r.id === id) || null;
  const done = (id) => drop((r) => r.id === id) > 0;

  // The private chat shows everything; a group shows only its own sessions, because its members can read the message.
  function view(chatId) {
    const at = now(), all = chatId === owner;
    const mine = (x) => all || x.chatId === chatId;
    const running = jobs().filter((j) => !j.hidden);
    const results = store().results.filter((r) => at - r.at < INBOX_LIMITS.keepMs && alive(r) && !running.some((j) => same(j, r)));
    const shown = results.filter(mine).sort((a, b) => b.at - a.at || b.id - a.id);
    // A pause is a row only while its button is the way on: not when the session already runs again, not for weeks.
    const paused = pauses().filter((p) => at - p.at < INBOX_LIMITS.pauseMs && alive(p) && !running.some((j) => same(j, p)));
    return {
      approvals: all ? approvals().length : 0,
      attention: shown.filter((r) => r.kind !== 'result'),
      pauses: paused.filter(mine),
      waiting: waiting().filter((x) => all || x.chatId === chatId),
      shift: all ? shift() : '',
      prompts: prompts().filter(mine),
      working: running.filter(mine).sort((a, b) => a.startedAt - b.startedAt),
      limits: limits().filter(mine),
      results: shown.filter((r) => r.kind === 'result'),
      elsewhere: all ? 0 : results.length - shown.length + paused.filter((x) => !mine(x)).length,
    };
  }
  const needs = (v) => v.approvals + v.prompts.length + v.attention.length + v.pauses.length;
  const badge = (chatId) => needs(view(chatId));

  function row(r, n, at, detail) {
    const name = esc(clip(title(r) || t('Chat'), INBOX_LIMITS.title));
    const link = messageLink(r);
    const icon = r.kind === 'question' ? '❓' : r.kind === 'failed' ? '⚠️' : '✅';
    const head = `${n}. ${icon} <b>${esc(label(r.projectKey))}</b> · ${link ? `<a href="${esc(link)}">${name}</a>` : name} · ${esc(ageText(r.at, at))}`;
    const text = detail ? clip(r.question || r.preview, detail) : '';
    return text ? `${head}\n   <i>${esc(text)}</i>` : head;
  }

  function draw(v, { detail, live }) {
    const at = now(), out = [t('📍 <b>Now</b>')], open = [];
    if (v.shift) out.push(esc(v.shift));
    const more = (n) => (n > 0 ? [t('…and {n} more', { n })] : []);
    const take = (list, cap) => list.slice(0, cap).map((r) => { open.push(r); return row(r, open.length, at, detail); });
    const count = needs(v);
    if (count) {
      out.push('', t('🔴 <b>Needs you: {n}</b>', { n: count }));
      if (v.approvals) out.push(t('• 🔐 Waiting for your approval: {n}', { n: v.approvals }));
      for (const p of v.prompts.slice(0, INBOX_LIMITS.attention)) {
        const link = messageLink(p), name = esc(clip(title(p) || t('Chat'), INBOX_LIMITS.title));
        out.push(`• ${p.kind === 'question' ? '❓' : '🔑'} <b>${esc(label(p.projectKey))}</b> · ${link ? `<a href="${esc(link)}">${name}</a>` : name} · ${esc(ageText(p.at, at))}${detail ? `\n   <i>${esc(clip(p.text, detail))}</i>` : ''}`);
      }
      out.push(...more(v.prompts.length - INBOX_LIMITS.attention));
      for (const p of v.pauses.slice(0, 3)) out.push(t('• ⏸ <b>{project}</b> · {agent}: limit reached, press "Continue" in its chat', { project: esc(label(p.projectKey)), agent: esc(p.agentId) }));
      out.push(...more(v.pauses.length - 3), ...take(v.attention, INBOX_LIMITS.attention), ...more(v.attention.length - INBOX_LIMITS.attention));
    } else out.push('', t('✨ Nothing needs you right now.'));
    if (v.working.length) {
      out.push('', t('🟢 <b>Working: {n}</b>', { n: v.working.length }));
      for (const j of v.working.slice(0, INBOX_LIMITS.working)) {
        const queued = j.queued ? t(' · {n} queued', { n: j.queued }) : '';
        out.push(`• <b>${esc(label(j.projectKey))}</b> · ${esc(clip(title(j) || t('New chat'), INBOX_LIMITS.title))} · ${esc(j.agentId)}${j.account ? ` (${esc(j.account)})` : ''} · ${esc(ageText(j.startedAt, at))}${esc(queued)}`);
        // The live copy is edited in place: without the ever-changing action it is edited only when something really moved.
        if (detail && !live && j.action) out.push(`   <i>${esc(clip(j.action, 70))}</i>`);
      }
      out.push(...more(v.working.length - INBOX_LIMITS.working));
    }
    if (v.waiting.length) {
      out.push('', t('⏳ <b>In the queue: {n}</b>', { n: v.waiting.length }));
      for (const x of v.waiting.slice(0, INBOX_LIMITS.waiting)) out.push(`• <b>${esc(label(x.project))}</b> · ${esc(clip(x.title, INBOX_LIMITS.title))}`, `   <i>${esc(x.reason)}</i>`);
      out.push(...more(v.waiting.length - INBOX_LIMITS.waiting));
    }
    if (v.limits.length) {
      const reset = resetText(v.limits);
      out.push('', reset ? t('⏸ <b>Paused by a limit: {n}</b> · continue by themselves after {reset}', { n: v.limits.length, reset: esc(reset) })
        : t('⏸ <b>Paused by a limit: {n}</b> · continue by themselves after the reset', { n: v.limits.length }));
    }
    if (v.results.length) {
      out.push('', t('📬 <b>New results: {n}</b>', { n: v.results.length }), ...take(v.results, INBOX_LIMITS.results), ...more(v.results.length - INBOX_LIMITS.results));
    }
    if (v.elsewhere) out.push('', t('🔒 In other chats: {n}. Open /now in the private chat to see everything.', { n: v.elsewhere }));
    return { text: out.join('\n'), open };
  }
  const visibleLength = (html) => html.replace(/<[^>]+>/g, '').length;

  function render(chatId, { live = false } = {}) {
    const v = view(chatId);
    let drawn = null;
    for (const detail of [140, 60, 0]) {
      drawn = draw(v, { detail, live });
      if (visibleLength(drawn.text) <= INBOX_LIMITS.text - 150) break;
    }
    let { text } = drawn;
    if (chatId === owner) text += `\n\n${t('<i>Pin this message: it updates itself.</i>')}`;
    const keyboard = [];
    const numbers = drawn.open.map((r, i) => ({ text: `${r.kind === 'question' ? '❓' : r.kind === 'failed' ? '⚠️' : '✅'} ${i + 1}`, callback_data: `ib:o:${r.id}` }));
    if (v.approvals) keyboard.push([{ text: t('🔐 Approvals ({count})', { count: v.approvals }), callback_data: 'ib:ap' }]);
    for (let i = 0; i < numbers.length; i += 4) keyboard.push(numbers.slice(i, i + 4));
    if (v.results.length) keyboard.push([{ text: t('✓ Mark results as read'), callback_data: 'ib:clear' }]);
    keyboard.push([{ text: t('🔄 Refresh'), callback_data: 'inbox' }, { text: t('⬅️ Menu'), callback_data: 'menu' }]);
    return { text, reply_markup: { inline_keyboard: keyboard } };
  }
  // Only plain results: a question or a failure stays until it is answered or closed by its own button.
  const clear = (chatId) => { const ids = new Set(view(chatId).results.map((r) => r.id)); return drop((r) => ids.has(r.id)); };

  // One opened row: what the session said, and how to continue it from here.
  function card(r, chatId) {
    const here = r.chatId === chatId, link = here ? null : messageLink(r);
    const head = `${r.kind === 'question' ? '❓' : r.kind === 'failed' ? '⚠️' : '✅'} <b>${esc(label(r.projectKey))}</b> · ${esc(clip(title(r) || t('Chat'), INBOX_LIMITS.title))}`;
    const hint = here ? t('↩️ Reply to this message to continue this session.') : t('Continue in the session\'s own chat.');
    const body = [r.preview, r.question && !r.preview.includes(r.question) ? r.question : ''].filter(Boolean).map(esc).join('\n\n');
    const buttons = [...(link ? [{ text: t('↗️ Open the session'), url: link }] : []), ...(r.kind === 'result' ? [] : [{ text: t('✓ Done'), callback_data: `ib:x:${r.id}` }])];
    return { text: [head, body, `<i>${esc(hint)}</i>`].filter(Boolean).join('\n\n'), here, ...(buttons.length ? { reply_markup: { inline_keyboard: [buttons] } } : {}) };
  }

  // ---- the self-updating copy (private chat only: in a group it would spend the shared message budget) ----
  function attach(chatId, messageId, payload) {
    if (chatId !== owner || !Number.isSafeInteger(messageId)) return;
    store().live = { messageId, last: JSON.stringify(payload), at: now() };
    save();
  }
  function detach(chatId, messageId) {
    const s = store();
    if (chatId !== owner || !s.live || s.live.messageId !== messageId) return;
    s.live = null;
    save();
  }
  let editing = false;
  // edit(messageId, payload) performs the Telegram call; a message that is gone stops the updates.
  async function refresh(edit) {
    const live = store().live;
    if (!live || editing || now() - live.at < INBOX_LIMITS.liveGapMs) return false;
    const payload = render(owner, { live: true });
    const next = JSON.stringify(payload);
    if (next === live.last) return false;
    editing = true;
    live.at = now();
    try {
      await edit(live.messageId, payload);
      live.last = next;
      save();
      return true;
    } catch (error) {
      const why = String(error?.tgData?.description || error?.message || error);
      if (/not modified/i.test(why)) live.last = next;
      else if (/not found|can't be edited|blocked|deactivated/i.test(why) && state.inbox.live === live) { state.inbox.live = null; save(); }
      return false;
    } finally { editing = false; }
  }
  return { record, handled, get, done, clear, view, badge, render, card, attach, detach, refresh };
}
