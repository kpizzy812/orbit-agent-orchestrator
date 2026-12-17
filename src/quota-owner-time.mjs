// Owner-local formatting for quota reset timestamps ("DD.MM HH:MM UTC+N").
// Configurable via QUOTA_DISPLAY_TZ or OWNER_TZ (IANA zone or fixed UTC offset); defaults to UTC+3.

export const DEFAULT_OWNER_TZ = 'UTC+3';

const OFFSET_RE = /^(?:(?:UTC|GMT)\s*)?([+-])(\d{1,2})(?::?(\d{2}))?$/i;
const p2 = (n) => String(n).padStart(2, '0');

let defaultOwnerTz = DEFAULT_OWNER_TZ;

function parseFixedOffset(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  if (/^(?:UTC|GMT|Z)$/i.test(s)) return 0;
  const m = s.match(OFFSET_RE);
  if (!m) return null;
  const sign = m[1] === '-' ? -1 : 1;
  const hours = Number(m[2]);
  const minutes = Number(m[3] || 0);
  if (minutes > 59) return null;
  const total = sign * (hours * 60 + minutes);
  if (total < -720 || total > 840) return null;
  return total || 0;
}

export function formatUtcOffset(offsetMin) {
  if (!offsetMin) return 'UTC';
  const sign = offsetMin > 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  const h = Math.floor(abs / 60);
  const m = abs % 60;
  return m ? `UTC${sign}${h}:${p2(m)}` : `UTC${sign}${h}`;
}

export function toIntlTimeZone(tz) {
  const s = String(tz ?? '').trim();
  if (!s) return null;
  const fixed = parseFixedOffset(s);
  if (fixed !== null) {
    if (fixed === 0) return 'UTC';
    const sign = fixed > 0 ? '+' : '-';
    const abs = Math.abs(fixed);
    return `${sign}${p2(Math.floor(abs / 60))}:${p2(abs % 60)}`;
  }
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: s });
    return s;
  } catch {
    return null;
  }
}

export function setDefaultOwnerTz(tz) {
  const valid = toIntlTimeZone(tz);
  if (valid) defaultOwnerTz = String(tz).trim();
}

export function resolveOwnerTz(tzOrOpts) {
  const explicitTz = typeof tzOrOpts === 'string' ? tzOrOpts : tzOrOpts?.tz;
  if (explicitTz && toIntlTimeZone(explicitTz)) return String(explicitTz).trim();
  const hasCustomEnv = Boolean(tzOrOpts && typeof tzOrOpts === 'object' && 'env' in tzOrOpts);
  const env = hasCustomEnv ? tzOrOpts.env : process.env;
  const fromEnv = env?.QUOTA_DISPLAY_TZ || env?.OWNER_TZ;
  if (fromEnv && toIntlTimeZone(fromEnv)) return String(fromEnv).trim();
  return hasCustomEnv ? DEFAULT_OWNER_TZ : defaultOwnerTz;
}

export function formatOwnerReset(epochMs, tzOrOpts) {
  if (typeof epochMs !== 'number' || !Number.isFinite(epochMs) || epochMs <= 0) return null;
  const date = new Date(epochMs);
  if (!Number.isFinite(date.getTime())) return null;
  const tz = resolveOwnerTz(tzOrOpts);
  const fixed = parseFixedOffset(tz);
  if (fixed !== null) {
    const shifted = new Date(epochMs + fixed * 60_000);
    return `${p2(shifted.getUTCDate())}.${p2(shifted.getUTCMonth() + 1)} ${p2(shifted.getUTCHours())}:${p2(shifted.getUTCMinutes())} ${formatUtcOffset(fixed)}`;
  }
  const parts = {};
  for (const { type, value } of new Intl.DateTimeFormat('en-GB', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(date)) parts[type] = value;
  const hourNum = Number(parts.hour) % 24;
  const localUtcMs = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), hourNum, Number(parts.minute), Number(parts.second));
  const offsetMin = Math.round((localUtcMs - Math.floor(epochMs / 1000) * 1000) / 60_000);
  return `${parts.day}.${parts.month} ${p2(hourNum)}:${parts.minute} ${formatUtcOffset(offsetMin)}`;
}
