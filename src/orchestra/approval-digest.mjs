import { createHash, randomBytes } from 'node:crypto';
import { t } from '../i18n.mjs';
import { analyzeApproval } from './intent.mjs';

// One card with every waiting approval, what each one does, and one "accept all ready" button.
// The digest stores a frozen manifest (id + content hash) and decides only those records, through the same
// decide() as the per-card buttons. Posts and ticket replies are never accepted in a batch.
// See docs/specs/frictionless-approvals.md, section 4.

const HOUR = 3_600_000;
const MAX_READY = 8;
const TEXT_LIMIT = 3800;
// rows (per-row review decisions) and digest (the morning text riding on a review card) are state and display, not content.
const VOLATILE = new Set(['status', 'views', 'cardId', 'cardDirty', 'error', 'approvedAt', 'approvalMethod', 'delivery', 'queuedAt', 'taskId', 'boundKey', 'publishedId', 'rows', 'digest']);
const canonical = value => Array.isArray(value) ? value.map(canonical)
  : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])])) : value;
export const recordHash = a => createHash('sha256')
  .update(JSON.stringify(canonical(Object.fromEntries(Object.entries(a).filter(([k]) => !VOLATILE.has(k)))))).digest('hex');
const html = text => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const hours = ms => Math.max(0, Math.round(ms / HOUR));
const isTask = a => a.kind == null || a.kind === 'task';

// Local hour and day in the owner's time zone (ORBIT_TZ, else the server's).
export function localClock(at, tz = process.env.ORBIT_TZ || undefined) {
  try {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' })
      .formatToParts(new Date(at)).map(p => [p.type, p.value]));
    return { day: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) };
  } catch { const d = new Date(at); return { day: d.toISOString().slice(0, 10), hour: d.getUTCHours() }; }
}

// What a record would do, from the detector over its full text, and whether the summary declares all of it.
export function describe(a) {
  if (a.kind === 'post') return { actions: ['publish'], ready: false, why: 'post' };
  if (a.kind === 'review_batch') return { actions: ['review'], ready: true };
  if (!isTask(a)) return { actions: [], ready: false, why: 'kind' };
  const inText = [...new Set(analyzeApproval(a.text || '').hits.map(h => h.action))];
  const inSummary = new Set(analyzeApproval(a.summary || '').hits.map(h => h.action));
  const hidden = inText.filter(x => !inSummary.has(x) && !(x === 'prod-write' && inSummary.size));
  return { actions: inText.length ? inText : [...inSummary], ready: hidden.length === 0, ...(hidden.length ? { why: 'hidden', hidden } : {}) };
}

// One morning message (integration of tracks C and D): when autonomy sends its morning digest, this list rides on it
// as a section (openSection -> the host sends -> bindSection, which also claims the morning) instead of a second
// message. morningPending(): the host's morning message is still due, so the own morning list waits for it.
// hostCard(recordId): re-render a hosting review card (the bot's approvalCard shows sectionView()).
export function createApprovalDigest({ s, owner, approvals, now, save, send, edit, updateCard, enabled = () => true,
  hour = Number(process.env.ORBIT_DIGEST_HOUR ?? 9), tz = process.env.ORBIT_TZ || undefined, log = () => {}, extra = () => ({ lines: [], rows: [], count: 0 }),
  morningPending = () => false, hostCard = null }) {
  // Other owner cards (ticket replies, the weekly bug payout): listed with their own buttons, never part of "accept all".
  const side = () => { try { const x = extra() || {}; return { lines: x.lines || [], rows: x.rows || [], count: x.count || 0 }; } catch { return { lines: [], rows: [], count: 0 }; } };
  const state = () => (s.approvalDigest ||= { digests: [], remindersDay: '', reminders: 0, morningDay: '', lastSentAt: 0, snoozeUntil: 0 });
  // A restart during a batch decision: never replay it, show it as interrupted.
  for (const d of state().digests) if (d.status === 'deciding') { d.status = 'failed'; d.error = 'interrupted'; }

  function view() {
    return approvals.open().map(a => {
      const info = describe(a);
      return { id: a.id, kind: a.kind || 'task', project: a.project || null, summary: a.summary || '', createdAt: a.createdAt,
        expiresAt: a.expiresAt, ...info, ready: info.ready && a.status === 'pending' };
    });
  }

  // Text and manifest together: only records fully rendered on the card can be in the batch.
  function listLines(record, limit = TEXT_LIMIT) {
    const at = now();
    const rows = view();
    const byId = new Map(rows.map(r => [r.id, r]));
    const more = side();
    const lines = [t('🔐 <b>Waiting for you: {count}</b>', { count: rows.length + more.count })];
    const manifest = [];
    for (const [index, r] of rows.entries()) {
      const a = approvals.get(r.id);
      const head = `• <code>#${html(r.id.slice(0, 6))}</code> ${html(r.project || '')} · ${html(r.actions.join(', ') || t('task'))} · ${t('{h} h', { h: hours(at - r.createdAt) })}`;
      const body = [`  ${html(r.summary.slice(0, 240))}`];
      if (isTask(a) && a.text) body.push(`  <i>${html(a.text.replace(/\s+/gu, ' ').slice(0, 160))}${a.text.length > 160 ? '…' : ''}</i>`);
      const mark = r.ready ? '' : r.why === 'post' ? t('  ⚠️ a post: open its card to see the preview') : r.why === 'hidden'
        ? t('  ⚠️ the task text also asks for: {actions}. Open it separately.', { actions: r.hidden.join(', ') }) : t('  ⚠️ open it separately');
      const block = [head, ...body, ...(mark ? [mark] : [])].join('\n');
      if (lines.join('\n').length + block.length + 200 > limit) { lines.push(t('…and {count} more in the list.', { count: rows.length - index })); break; }
      lines.push(block);
      if (r.ready && manifest.length < MAX_READY && a) manifest.push({ id: a.id, hash: recordHash(a) });
    }
    if (record) record.items = manifest;
    for (const line of more.lines) lines.push(html(line));
    return { lines, manifest, byId, more };
  }
  function render(record) {
    const { lines, manifest, byId, more } = listLines(record);
    const buttons = [];
    if (record && manifest.length) buttons.push([{ text: t('✅ Accept all ready ({count})', { count: manifest.length }), callback_data: `orch:dg:all:${record.id}` }]);
    buttons.push([{ text: t('🔎 One by one'), callback_data: 'orch:requests:0' }, ...(record ? [{ text: t('⏰ Later'), callback_data: `orch:dg:later:${record.id}` }] : [])]);
    buttons.push(...more.rows);
    lines.push(manifest.length ? t('"Accept all" confirms exactly the {count} marked lines above; anything added later needs its own button.', { count: manifest.length })
      : t('Nothing can be accepted in a batch: open the cards one by one.'));
    return { text: lines.join('\n'), reply_markup: { inline_keyboard: buttons }, byId };
  }

  function resultCard(d) {
    const label = { approved: t('started'), queued: t('queued, starts when the folder is free'), published: t('published'), reviewing: t('recording'), failed: t('failed') };
    const lines = [d.status === 'failed' ? t('🔐 <b>Batch decision interrupted.</b> Check the cards one by one.') : t('🔐 <b>Accepted in one tap:</b>')];
    for (const r of d.results || []) lines.push(`• <code>#${html(r.id.slice(0, 6))}</code> ${html(r.project || '')}: ${html(label[r.status] || r.status)}${r.error ? ` (${html(r.error)})` : ''}`);
    return { text: lines.join('\n'), reply_markup: { inline_keyboard: [] } };
  }

  const outdated = () => ({ text: t('🔐 This list is outdated: a newer one was sent.'), reply_markup: { inline_keyboard: [] } });
  // Show a list's current state: its own message, or the morning message it rides on (which keeps its other text).
  async function refresh(d, card) {
    if (d.hostRecord) return Promise.resolve(hostCard?.(d.hostRecord)).catch(() => {});
    if (!d.messageId) return;
    let view = card;
    if (d.hosted) {
      const section = sectionView(d.id);
      view = { text: [d.head || '', section?.text || ''].filter(Boolean).join('\n\n'), reply_markup: { inline_keyboard: [...(section?.buttons || []), ...(d.headButtons || [])] } };
    }
    return Promise.resolve(edit?.(d.chatId, d.messageId, view)).catch(() => {});
  }
  async function retire(except) {
    for (const d of state().digests) {
      // A section that is being sent with its host right now is not retired by it.
      if (d.id === except || d.status !== 'open' || (d.hosted && !d.messageId && !d.hostRecord)) continue;
      d.status = 'superseded';
      await refresh(d, outdated());
    }
  }

  // ---------- one morning message (section of the autonomy digest) ----------
  const HOSTED_LIMIT = 1400;
  const findDigest = id => state().digests.find(x => x.id === id) || null;
  // The morning is taken for today (owner's day): tick() will not send its own morning list.
  function claimMorning() {
    const st = state();
    const day = localClock(now(), tz).day;
    const free = st.morningDay !== day;
    st.morningDay = day;
    save();
    return free;
  }
  // The approvals block for the host's message, or null when nothing is waiting. Nothing is sent here.
  function openSection() {
    if (!enabled() || (!view().length && !side().count)) return null;
    const at = now();
    const d = { id: randomBytes(6).toString('hex'), owner, generation: s.generation, createdAt: at, status: 'open', reason: 'morning', hosted: true, items: [],
      chatId: s.chatId, threadId: s.threadId };
    const { lines, more } = listLines(d, HOSTED_LIMIT);
    // A hosting message has no room for the paged list: each request also has its own card.
    d.text = [...lines, t('One by one: /orchestrator approvals')].join('\n');
    // Side cards (the weekly payout) keep their own buttons while the list is open; their result is a message of its own.
    d.sideRows = more.rows;
    state().digests = [...state().digests.filter(x => x.status === 'open' || at - x.createdAt < 2 * 86_400_000).slice(-9), d];
    save();
    return { id: d.id, count: d.items.length, ...sectionView(d.id) };
  }
  // host: { recordId } (a review card) or { chatId, threadId, messageId, head, headButtons } (a plain message).
  async function bindSection(id, host = {}) {
    const d = findDigest(id);
    if (!d || !d.hosted) return false;
    if (host.recordId) {
      const a = approvals.get(host.recordId);
      d.hostRecord = host.recordId;
      // "Accept all ready" on the morning message also accepts the ready branches of the review card.
      if (a && a.status === 'pending' && !d.items.some(i => i.id === a.id)) d.items.push({ id: a.id, hash: recordHash(a) });
    } else Object.assign(d, { chatId: host.chatId ?? d.chatId, threadId: host.threadId ?? d.threadId, messageId: host.messageId ?? null,
      head: String(host.head || ''), headButtons: Array.isArray(host.headButtons) ? host.headButtons : [] });
    state().lastSentAt = now();
    claimMorning();
    save();
    await retire(d.id);
    return true;
  }
  // The host could not send: the section never existed.
  function dropSection(id) {
    state().digests = state().digests.filter(x => x.id !== id);
    save();
  }
  // Current text and buttons of a section. extraReady: undecided rows of the hosting review card, accepted by the same button.
  function sectionView(id, { extraReady = 0 } = {}) {
    const d = findDigest(id);
    if (!d || !d.hosted) return null;
    if (d.status === 'open') {
      const count = d.items.filter(i => i.id !== d.hostRecord).length + extraReady;
      return { text: [d.text, count ? t('"Accept all" confirms exactly the {count} marked lines above; anything added later needs its own button.', { count })
        : t('Nothing can be accepted in a batch: open the cards one by one.')].join('\n'),
        buttons: [...(count ? [[{ text: t('✅ Accept all ready ({count})', { count }), callback_data: `orch:dg:all:${d.id}` }]] : []), ...(d.sideRows || [])], open: true };
    }
    if (d.status === 'superseded') return { text: outdated().text, buttons: [], open: false };
    if (d.status === 'deciding') return { text: d.text, buttons: [], open: false };
    return { text: resultCard(d).text, buttons: [], open: false };
  }

  async function sendDigest(reason = 'manual', where = null) {
    if (!enabled()) return null;
    const at = now();
    const d = { id: randomBytes(6).toString('hex'), owner, generation: s.generation, createdAt: at, status: 'open', reason, items: [],
      chatId: where?.chatId ?? s.chatId, threadId: where?.threadId ?? s.threadId };
    const card = render(d);
    if (!view().length && !side().count) return null;
    state().digests = [...state().digests.filter(x => x.status === 'open' || at - x.createdAt < 2 * 86_400_000).slice(-9), d];
    state().lastSentAt = at;
    save();
    await retire(d.id);
    try {
      const message = await send(d.chatId, d.threadId, card.text, { parse_mode: 'HTML', reply_markup: card.reply_markup });
      if (message?.message_id) d.messageId = message.message_id;
    } catch (error) { log({ event: 'orchestra.digest.send', error: String(error?.message || error).slice(0, 200) }); }
    save();
    return d;
  }

  // One server-side claim per digest; each record goes through decide() like its own button.
  async function decideAll(id, actor, method = 'digest') {
    if (actor !== owner) throw new Error(t('Owner only.'));
    if (method === 'voice') throw new Error(t('A batch decision needs a button, not a voice code.'));
    const d = state().digests.find(x => x.id === id);
    if (!d || d.status !== 'open' || d.generation !== s.generation) return { record: d || null, changed: false };
    d.status = 'deciding';
    d.results = [];
    save();
    for (const item of d.items) {
      const a = approvals.get(item.id);
      const result = { id: item.id, project: a?.project || null };
      if (!a || a.status !== 'pending') result.status = a ? t('decided elsewhere') : t('not found');
      else if (recordHash(a) !== item.hash) result.status = t('changed after the list was sent; open it separately');
      else {
        try {
          const decided = await approvals.decide(a.id, true, owner, method);
          result.status = decided.changed ? decided.record.status : t('decided elsewhere');
          if (decided.record?.error) result.error = decided.record.error;
          if (decided.changed) await Promise.resolve(updateCard?.(decided.record)).catch(() => {});
        } catch (error) { result.status = 'failed'; result.error = String(error?.message || error).slice(0, 200); }
      }
      d.results.push(result);
      save();
    }
    d.status = 'done';
    save();
    await refresh(d, resultCard(d));
    return { record: d, changed: true, card: resultCard(d), hosted: Boolean(d.hosted) };
  }

  function snooze(id, actor) {
    if (actor !== owner) return false;
    const d = state().digests.find(x => x.id === id);
    if (!d) return false;
    const { hour: h } = localClock(now(), tz);
    // Until the next morning digest.
    state().snoozeUntil = now() + (((hour - h + 24) % 24) || 24) * HOUR;
    save();
    return true;
  }

  // Morning digest when something is open; a reminder for old buttons every 6 h at most, 3 a day, not at night.
  async function tick() {
    if (!enabled()) return null;
    const open = view();
    if (!open.length && !side().count) return null;
    const at = now();
    const st = state();
    const clock = localClock(at, tz);
    if (clock.hour >= hour && st.morningDay !== clock.day) {
      // Autonomy's morning digest is still due today: this list rides on it (it claims the morning) instead.
      if (morningPending()) return null;
      st.morningDay = clock.day;
      return sendDigest('morning');
    }
    const quiet = clock.hour >= 23 || clock.hour < 8;
    if (st.remindersDay !== clock.day) { st.remindersDay = clock.day; st.reminders = 0; }
    if (!open.length) return null; // side cards are announced once, in the morning list
    const oldest = Math.min(...open.map(r => r.createdAt));
    if (!quiet && at - oldest >= 4 * HOUR && at - st.lastSentAt >= 6 * HOUR && st.reminders < 3 && at >= (st.snoozeUntil || 0)) {
      st.reminders++;
      return sendDigest('reminder');
    }
    return null;
  }

  return { view, render, sendDigest, decideAll, snooze, tick, resultCard, state, claimMorning, openSection, bindSection, dropSection, sectionView };
}
