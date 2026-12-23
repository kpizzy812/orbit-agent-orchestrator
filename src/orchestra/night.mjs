// Night window for autonomy: local time in the installation's time zone, windows that cross midnight,
// and a stable key per night (the local date on which the window started). Pure functions, no state.
export const NIGHT_DEFAULTS = Object.freeze({ from: '23:00', to: '08:00', maxRuns: 6, minScore: 0 });

const hm = value => {
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(value ?? '').trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};
export const validTime = value => hm(value) !== null;
export const sameTime = (a, b) => hm(a) !== null && hm(a) === hm(b);
// The previous calendar date, by date arithmetic (a DST repeat or skip cannot shift it).
const previousDate = date => new Date(Date.parse(`${date}T12:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
export function validZone(tz) {
  if (typeof tz !== 'string' || !tz.trim() || tz.length > 64) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}
export const defaultZone = (env = process.env) => [env.ORBIT_TZ, env.QUOTA_DISPLAY_TZ, env.OWNER_TZ].find(validZone) || 'UTC';

const formatters = new Map();
function parts(at, tz) {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    formatters.set(tz, f);
  }
  const p = Object.fromEntries(f.formatToParts(new Date(at)).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, minutes: Number(p.hour) % 24 * 60 + Number(p.minute) };
}

// The next moment at which the clock of this zone shows HH:MM (never the current minute).
export function nextTime(value, tz, at) {
  const target = hm(value);
  if (target === null) return null;
  const zone = validZone(tz) ? tz : 'UTC', minute = Math.floor(at / 60_000) * 60_000;
  let result = minute + ((target - parts(at, zone).minutes + 1440) % 1440 || 1440) * 60_000;
  // The clocks changed in between: correct by the difference, at most an hour or two.
  const off = target - parts(result, zone).minutes;
  if (off && Math.abs(off) <= 180) result += off * 60_000;
  return result;
}

// Normalizes a policy from the installation file or the owner's command; invalid fields fall back to defaults.
export function normalizeNight(input = {}, env = process.env) {
  const src = input && typeof input === 'object' ? input : {};
  const intIn = (v, lo, hi, d) => Number.isInteger(v) && v >= lo && v <= hi ? v : d;
  let from = validTime(src.from) ? String(src.from).trim().padStart(5, '0') : NIGHT_DEFAULTS.from;
  let to = validTime(src.to) ? String(src.to).trim().padStart(5, '0') : NIGHT_DEFAULTS.to;
  // An empty window would never end (no digest, cards held forever): fall back to the defaults.
  if (sameTime(from, to)) ({ from, to } = NIGHT_DEFAULTS);
  return {
    from, to,
    tz: validZone(src.tz) ? src.tz : defaultZone(env),
    maxRuns: intIn(src.maxRuns, 0, 50, NIGHT_DEFAULTS.maxRuns),
    minScore: typeof src.minScore === 'number' && Number.isFinite(src.minScore) && src.minScore >= 0 ? src.minScore : NIGHT_DEFAULTS.minScore,
  };
}

// inside: whether `at` is in the window; key: the night `at` belongs to (inside) or the last night that has
// fully ended (outside). from === to means a 24 h window that never ends, which is rejected by callers.
export function nightWindow(at, policy) {
  const tz = validZone(policy.tz) ? policy.tz : 'UTC';
  const from = hm(policy.from) ?? hm(NIGHT_DEFAULTS.from), to = hm(policy.to) ?? hm(NIGHT_DEFAULTS.to);
  const now = parts(at, tz);
  const yesterday = () => previousDate(now.date);
  const m = now.minutes;
  if (from === to) return { inside: false, key: null, tz };
  if (from < to) {
    const inside = m >= from && m < to;
    return { inside, key: inside || m >= to ? now.date : yesterday(), tz };
  }
  const inside = m >= from || m < to;
  if (inside) return { inside, key: m >= from ? now.date : yesterday(), tz };
  return { inside, key: yesterday(), tz };
}
