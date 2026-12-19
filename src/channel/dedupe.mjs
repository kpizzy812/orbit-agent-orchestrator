// Duplicate and repeated-topic detection without a model: the same story from several channels shares links,
// numbers, tickers and Latin names even when the wording (or the language) differs.
import { canonicalUrl, stripUrls } from './text.mjs';

const STOP = new Set(['the', 'and', 'with', 'from', 'this', 'that', 'for', 'are', 'was', 'has', 'have', 'will', 'its', 'new', 'not', 'but', 'you', 'all', 'can', 'our', 'out',
  'https', 'http', 'www', 'com', 'org', 'net', 'html', 'amp', 'nbsp', 'news', 'via', 'more', 'read', 'link']);
const WORD = /[\p{L}\p{N}]{4,}/gu;
const stem = (w) => w.toLowerCase().slice(0, 6);        // crude, language independent: "bitcoin", "bitcoins", "bitcoin's" meet

export function fingerprint(text, links = []) {
  const body = String(text ?? '');
  const prose = stripUrls(body);
  const words = new Set((prose.match(WORD) || []).filter((w) => !STOP.has(w.toLowerCase())).map(stem));
  const anchors = new Set();
  for (const w of prose.match(/\$?[A-Za-z][A-Za-z0-9]{2,}/g) || []) {
    const lw = w.toLowerCase().replace(/^\$/, '');
    if (!STOP.has(lw) && lw.length >= 3) anchors.add(lw);
  }
  for (const n of prose.match(/\d[\d.,]*\d|\d/g) || []) {
    const digits = n.replace(/[.,]/g, '');
    if (digits.length >= 2 || /[.,]/.test(n)) anchors.add(`#${n.replace(/,/g, '.')}`);
  }
  const urls = new Set([...links, ...(body.match(/https?:\/\/[^\s)<>"]+/g) || [])].map(canonicalUrl).filter(Boolean));
  return { w: [...words].slice(0, 40), a: [...anchors].slice(0, 30), u: [...urls].slice(0, 8) };
}

const overlap = (x, y) => { let n = 0; for (const v of x) if (y.has(v)) n++; return n; };

// -> { dup, score, why } ; thresholds are deliberately conservative: a false "duplicate" hides news, a miss costs one card.
export function compare(fa, fb) {
  const ua = new Set(fa.u), ub = new Set(fb.u);
  if (overlap(ua, ub) > 0) return { dup: true, score: 1, why: 'link' };
  const wa = new Set(fa.w), wb = new Set(fb.w);
  const inter = overlap(wa, wb);
  const jac = wa.size && wb.size ? inter / (wa.size + wb.size - inter) : 0;
  if (jac >= 0.5 && inter >= 5) return { dup: true, score: jac, why: 'text' };
  // A short news item against a long own analysis of the same story: most of the short one's words sit inside the long one.
  const smallW = Math.min(wa.size, wb.size);
  if (smallW >= 8 && inter >= 8 && inter / smallW >= 0.6 && Math.max(wa.size, wb.size) >= smallW * 1.8) return { dup: true, score: inter / smallW, why: 'contained' };
  const aa = new Set(fa.a), ab = new Set(fb.a);
  const shared = overlap(aa, ab);
  const small = Math.min(aa.size, ab.size);
  const anchorScore = small ? shared / small : 0;
  if (shared >= 4 && anchorScore >= 0.6) return { dup: true, score: anchorScore, why: 'names' };
  return { dup: false, score: Math.max(jac, anchorScore), why: '' };
}

export function findDuplicate(fp, pool) {
  for (const item of pool) {
    const r = compare(fp, item.fp);
    if (r.dup) return { item, ...r };
  }
  return null;
}
