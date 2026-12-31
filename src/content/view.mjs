// What the owner sees in the content topic: the card of a reel, its closed line and the pinned summary.
import { t } from '../i18n.mjs';
import { formatOwnerReset } from '../quota-owner-time.mjs';

export const esc = text => String(text ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
export function clock(at, tz) {
  const [day, time] = formatOwnerReset(at, tz).split(' ');
  return { day, time };
}
export const planDay = date => (date ? `${date.slice(8, 10)}.${date.slice(5, 7)}` : '');

export const started = p => Object.keys(p.marks).length > 0;
export const finished = p => Boolean(p.skippedAt) || p.platforms.every(x => p.marks[x.id]);
export const waiting = packs => packs.filter(p => !['closing', 'clearing', 'done', 'removing'].includes(p.status))
  .sort((a, b) => (a.date || '9999').localeCompare(b.date || '9999') || a.seq - b.seq);

export function cardView(p, tz, undoSeconds) {
  const head = `<b>${esc(p.title)}</b>${p.project ? ` · ${esc(p.project)}` : ''}${p.date ? ` · 📅 ${planDay(p.date)}` : ''}`;
  if (p.status === 'clearing' || p.status === 'done') {
    const outcome = started(p) ? `✅ ${esc(p.title)} · ${t('out {day}', { day: clock(p.doneAt, tz).day })}` : `🚫 ${esc(p.title)} · ${t('will not be published')}`;
    return { text: outcome, reply_markup: { inline_keyboard: [] } };
  }
  const marks = p.platforms.filter(x => p.marks[x.id]).map(x => { const c = clock(p.marks[x.id], tz); return `✅ ${esc(x.label)} · ${c.day} ${c.time}`; });
  if (p.status === 'closing') {
    const line = started(p) ? t('All done. The pack folds into one line in {seconds} s.', { seconds: undoSeconds }) : t('Will not be published. The pack folds into one line in {seconds} s.', { seconds: undoSeconds });
    return { text: [head, ...marks, line].join('\n'), reply_markup: { inline_keyboard: [[{ text: t('↩️ Bring back'), callback_data: `ct:${p.id}:undo` }]] } };
  }
  const buttons = p.platforms.map(x => ({ text: p.marks[x.id] ? `✅ ${x.label} ${clock(p.marks[x.id], tz).time}` : x.label, callback_data: `ct:${p.id}:${x.id}` }));
  const rows = [];
  for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2));
  rows.push([{ text: t('🚫 Will not publish'), callback_data: `ct:${p.id}:skip` }]);
  return { text: [head, ...(marks.length ? marks : [t('Tap where it is already out.')])].join('\n'), reply_markup: { inline_keyboard: rows } };
}

// The stock counts reels nothing is out of yet, one a day: a half-published reel is not a reserve any more.
export function stock(packs) {
  const groups = new Map();
  for (const p of waiting(packs)) {
    if (!groups.has(p.project)) groups.set(p.project, { project: p.project, fresh: [], open: [] });
    groups.get(p.project)[started(p) ? 'open' : 'fresh'].push(p);
  }
  return [...groups.values()];
}

export function summaryView(packs) {
  const lines = [t('📌 <b>What to publish</b>')], groups = stock(packs);
  const name = p => `${esc(p.title)}${p.date ? ` · ${planDay(p.date)}` : ''}`;
  if (!groups.length) lines.push(t('Everything is out. No stock left.'));
  for (const g of groups) {
    lines.push('', `<b>${esc(g.project || t('No project'))}</b> · ${t('stock for {days} d.', { days: g.fresh.length })}`);
    for (const p of g.open.slice(0, 5)) lines.push(`⏳ ${t('Finish')}: ${name(p)} (${p.platforms.filter(x => !p.marks[x.id]).map(x => esc(x.label)).join(', ')})`);
    if (g.fresh.length) lines.push(`▶️ ${t('Next')}: <b>${name(g.fresh[0])}</b>`);
    g.fresh.slice(1, 11).forEach((p, i) => lines.push(`${i + 2}. ${name(p)}`));
    if (g.fresh.length > 11) lines.push(t('and {count} more', { count: g.fresh.length - 11 }));
  }
  const broken = packs.filter(p => ['error', 'unsure'].includes(p.status));
  if (broken.length) lines.push('', `⚠️ ${t('Did not arrive in full')}: ${broken.slice(0, 5).map(p => esc(p.title)).join(', ')}`);
  if (groups.some(g => g.fresh.length)) lines.push('', `<i>${t('Stock is counted as one reel a day.')}</i>`);
  while (lines.join('\n').length > 4000) lines.pop(); // whole lines only: a cut tag would break the message
  return lines.join('\n');
}
