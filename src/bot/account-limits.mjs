// What is left on one Claude account, as the owner reads it in the account menu, /usage and under a waiting task.
import { t } from '../i18n.mjs';
import { clockText, isCurrentUsage } from './limit-queue.mjs';

// A window that was reset, or never read, has no figure: nothing is assumed to be left or spent.
function windowLeft(w, at, now, tz) {
  if (!Number.isFinite(w?.used)) return { text: t('no reading') };
  const time = clockText(at, tz, now);
  if (w.resetsAt && w.resetsAt <= now) return { text: t('reset after the reading of {time}, not measured since', { time }) };
  const left = Math.max(0, 1 - w.used);
  const share = left > 0 && left < 0.01 ? '<1%' : `${Math.round(left * 100)}%`;
  const reset = w.resetsAt ? ` (${t('resets')} ${clockText(w.resetsAt, tz, now)})` : '';
  const value = left > 0 ? share : t('0%, used up');
  if (isCurrentUsage(w, now, at)) return { text: `${value}${reset}`, at };
  return { text: `${t('{value} by an old reading of {time}', { value, time })}${reset}` };
}

export function accountLimitLine({ id, reserve = false, usage = null, limitedUntil = 0, now = Date.now(), tz }) {
  const name = reserve ? t('Reserve account {account}', { account: id }) : t('Main account {account}', { account: id });
  const limit = limitedUntil > now ? t('at its limit until {reset}', { reset: clockText(limitedUntil, tz, now) }) : '';
  if (!usage) return `${name}${limit ? `: ${limit};` : ':'} ${t('no limit reading yet')}.`;
  const five = windowLeft(usage.fiveHour, usage.fiveHour?.at ?? usage.at, now, tz);
  const week = windowLeft(usage.week, usage.week?.at ?? usage.at, now, tz);
  const left = t('left: 5 hours {five}; week {week}', { five: five.text, week: week.text });
  // Old and reset windows name their own reading; this is the time of the current ones.
  const at = Math.max(0, five.at || 0, week.at || 0);
  const read = at ? ` ${t('Reading of {time}.', { time: clockText(at, tz, now) })}` : '';
  return `${name}${limit ? `: ${limit};` : ','} ${left}.${read}`;
}
