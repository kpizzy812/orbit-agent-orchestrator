// The evening line of the digest: once a day the owner gets in up to 500 characters what is ready, what broke and what waits
// for his choice. It goes out through the sender of the morning digest (autonomy.mjs). What the orchestrator already told him
// during the day is left out, and a day without news sends nothing. No model: the sentences are those of the reports.
import { resolveOwnerTz, toIntlTimeZone } from '../quota-owner-time.mjs';
import { data, t } from '../i18n.mjs';
import { isNoiseTitle } from '../miniapp/session-title.mjs';
import { cutText, plainLine } from './intake.mjs';
import { nextTime, validTime, validZone } from './night.mjs';

const MINUTE = 60_000, HOUR = 60 * MINUTE;
export const DAY_SUMMARY = Object.freeze({ at: '21:00', max: 500 });
const LATE = 3 * HOUR;       // a bot that was down at the hour still sends it within this time
const TRIES = 3, RETRY = 5 * MINUTE, KEEP = 120, KEEP_MS = 36 * HOUR, NAMED = 3, ITEM = 90;

// The first sentence of a report that reads without it: no paths, hashes, file names or addresses.
const TECH = /https?:\/\/\S+|(?:[\w@~.-]*\/){1,}[\w@.-]+|\b[a-f0-9]{7,40}\b|(?<![\p{L}\p{N}])[\w-]+\.(?:m?[jt]sx?|json|md|png|jpe?g|mp4|py|css|html|log|txt|sh|ya?ml|glb)\b/iu;
export function sentenceOf(report) {
  for (const raw of String(report ?? '').split('\n')) {
    if (/^\s*(?:#{1,6}\s|-{3,}|```|\||[A-Z_]{3,} \{)/u.test(raw)) continue;
    const line = plainLine(raw);
    const first = (/^.*?[.!?](?=\s|$)/u.exec(line)?.[0] || line).replace(/[.:;,\s]+$/u, '');
    if (first.length < 12) continue;
    if (!TECH.test(first)) return cutText(first, ITEM).replace(/[.:;,\s]+$/u, '');
  }
  return '';
}

const NOT_DONE = /\b(?:not (?:done|finished|ready|completed?)|incomplete|blocked|stopped|failed)\b/iu;
const notDone = text => NOT_DONE.test(text) || data('daySummary.notDone', /(?!)/u, { ORBIT_LANG: 'ru' }).test(text);
// The title of a chat names the work better than the first sentence of its report.
const titled = title => { const text = plainLine(title); return text.length >= 8 && !/^\[|…$/u.test(text) && !TECH.test(text) && !isNoiseTitle(text) ? text : ''; };

// groups: { ready, broken, waiting }, each [{ project, text }] with the newest first; an empty text is only counted.
export function summaryText({ ready = [], broken = [], waiting = [] }, max = DAY_SUMMARY.max) {
  const blocks = [[t('Ready'), ready], [t('Not finished or broke'), broken], [t('Waiting for your choice'), waiting]].filter(([, list]) => list.length);
  if (!blocks.length) return '';
  const render = (named, length) => [t('The day in short.'), ...blocks.map(([title, list]) => {
    const shown = list.filter(x => x.text).slice(0, named).map(x => `${x.project ? `${x.project}: ` : ''}${cutText(x.text, length)}`);
    const rest = list.length - shown.length;
    return `${title}: ${[...shown, ...(rest ? [shown.length ? t('{count} more', { count: rest }) : String(rest)] : [])].join('; ')}.`;
  })].join('\n').replace(/…\./gu, '…');
  for (const length of [ITEM, 60, 40]) for (let named = NAMED; named > 0; named--) {
    const text = render(named, length);
    if (text.length <= max) return text;
  }
  return render(0, 0).slice(0, max);
}

// titleOf(key): the title of the session or backlog item, '' when there is none.
// config(): { at, tz, off } of the installation file. waiting(): [{ id, project, text }] that wait for the owner now.
// quiet(): a night shift is running, its own summary comes at the end. since(): until when an older digest covered the backlog.
export function createDaySummary({ s, now, save, config = () => ({}), waiting = () => [], allowed = () => true, nameOf = key => key, titleOf = () => '', quiet = () => false, since = () => 0, send = null }) {
  const state = () => (s.daySummary ||= { rows: [] });
  const policy = () => {
    const own = state(), file = config() || {};
    const tz = [file.tz].find(validZone) || toIntlTimeZone(resolveOwnerTz({ env: process.env })) || 'UTC';
    return { off: own.off ?? file.off === true, at: own.at || (validTime(file.at) ? file.at : DAY_SUMMARY.at), tz };
  };
  // id: the delivery that carries the report to the orchestrator, key: the session or backlog item. The latest result of a key counts.
  function add({ id, key, project, report, ok, backlog = false }) {
    const x = state();
    x.rows = [...(x.rows || []).filter(r => r.key !== key && now() - r.at < KEEP_MS), { id, key, project, at: now(), ok: Boolean(ok) && !notDone(sentenceOf(report)), text: sentenceOf(report), ...(backlog ? { backlog: true } : {}) }].slice(-KEEP);
    save();
  }
  function told(id) {
    const row = id && state().rows?.find(r => r.id === id);
    if (row && !row.told) { row.told = true; save(); }
  }
  function collect() {
    const rows = (state().rows || []).filter(r => !r.told && allowed(r.project) && now() - r.at < KEEP_MS && !(r.backlog && r.at <= since())).reverse();
    const named = r => ({ project: nameOf(r.project), text: titled(titleOf(r.key)) || r.text });
    const open = waiting();
    const asked = new Set(state().asked || []);
    return { ready: rows.filter(r => r.ok).map(named), broken: rows.filter(r => !r.ok).map(named), open,
      fresh: open.some(x => !asked.has(x.id)), waiting: open.map(x => ({ project: nameOf(x.project), text: x.text })) };
  }
  let busy = false;
  async function tick() {
    const { off, at, tz } = policy();
    if (off || !send || busy || quiet()) return false;
    const due = nextTime(at, tz, now() - LATE);
    if (due > now()) return false;
    const x = state();
    if (x.key === due && (x.done || x.tries >= TRIES || now() < x.nextAt)) return false;
    const day = collect();
    // What only waits since yesterday and was named then is no news.
    const text = day.ready.length || day.broken.length || day.fresh ? summaryText(day) : '';
    Object.assign(x, { key: due, done: !text, tries: x.key === due ? (x.tries || 0) + 1 : 1, nextAt: now() + RETRY });
    const startedAt = now();
    save();
    if (!text) return false;
    busy = true;
    try {
      if (!await Promise.resolve(send({ day: text })).catch(() => false)) return false;
      Object.assign(x, { done: true, sentAt: now(), asked: day.open.map(o => o.id).slice(-100), rows: x.rows.filter(r => r.at > startedAt) });
      save();
      return true;
    } finally { busy = false; }
  }
  // '21:30' | 'on' | 'off' -> the line for the owner.
  function command(value) {
    if (value === 'off' || value === 'on') state().off = value === 'off';
    else if (validTime(value)) Object.assign(state(), { at: value.padStart(5, '0'), off: false });
    else if (value) return t('Expected HH:MM, on or off.');
    save();
    const p = policy();
    return p.off ? t('The daily summary is off.') : t('The daily summary comes at {time} ({tz}). A day without news sends nothing.', { time: p.at, tz: p.tz });
  }
  return { add, told, tick, command, collect, policy };
}
