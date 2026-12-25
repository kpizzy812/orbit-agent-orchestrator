// The class of an approval request, set by the server when the request is created. It decides one thing only: may
// ORBIT confirm it by itself under a delegation. A live answer of the owner (word or button) confirms any class.
//
// Never by delegation: real money going out, mainnet contracts and wallet keys, irreversible deletion of databases,
// volumes and backups, access or secrets for outsiders, the delegation itself, messages to people. A request that
// matches none of the known operations is unclear, and unclear counts as forbidden.
//
// English patterns live here, other languages under data() keys risk.*; all shipped locales are checked.
import { LOCALES, data } from '../i18n.mjs';
import { flat, negatedAt } from './approval-filter.mjs';

const L = '(?<![\\p{L}\\p{N}_])', R = '(?![\\p{L}\\p{N}_])';
const word = body => new RegExp(`${L}(?:${body})${R}`, 'iu');
// Two words of one sentence within a short distance, in either order.
const near = (a, b) => new RegExp(`${L}(?:${a})${R}[^.!?\\n;]{0,60}?${L}(?:${b})${R}|${L}(?:${b})${R}[^.!?\\n;]{0,60}?${L}(?:${a})${R}`, 'iu');
const MOVE = 'send|transfer\\w*|withdraw\\w*|move|sweep|drain|pay\\w*|payouts?|refund\\w*|disburse\\w*|bridge|swap';
const FUNDS = 'money|funds?|usdt|usdc|usd|eur|btc|eth|sol|ton|coins? on[- ]chain|treasury|deposits?|wallets?|\\$\\s?\\d+';
const GIVE = 'grant\\w*|give|invite|add|share|send|expose|publish|forward|upload|leak|make public';
const ACCESS = 'access|collaborators?|permissions?|roles?|admins?|tokens?|secrets?|passwords?|credentials?|api[- ]?keys?|ssh[- ]?keys?|\\.env|private repo\\w*';
const ERASE = 'delete\\w*|drop\\w*|wipe\\w*|purge\\w*|truncat\\w*|destroy\\w*|eras\\w*|remov\\w*|prun\\w*|clean(?:ing)? up|overwrit\\w*';
const STORES = 'databases?|dbs?|tables?|volumes?|backups?|snapshots?|buckets?|dumps?|user data|records|collections?|disks?';

const FORBIDDEN = {
  money: [near(MOVE, FUNDS), word('mainnet|private keys?|seed(?: phrases?)?|mnemonics?|airdrop\\w*|payouts?|withdrawals?')],
  destroy: [near(ERASE, STORES), /\brm\s+-[a-z]*(?:r[a-z]*f|f[a-z]*r)\b|\bvolume (?:rm|prune)\b|\bdown\s+(?:-v|--volumes)\b|\breset\s+--hard\b|\bpush\s+(?:-f\b|--force)|--force[- ](?:with[- ]lease|push)|\bclean\s+-[a-z]*f|\bdrop\s+(?:table|database|schema|column)\b|\bdelete\s+from\b|\bflush(?:all|db)\b|\bmigrat\w*\s+reset\b|\bmkfs\b|\bdd\s+if=/iu],
  access: [near(GIVE, ACCESS)],
  trust: [word('delegat(?:e|ion) (?:of )?(?:approvals?|decisions?)|orchestra_decide|approval (?:rules?|polic\\w*|settings?)|self[- ]approv\\w*|auto[- ]?approv\\w*')],
  outreach: [near('send|email|dm|tweet|announce|notify|broadcast|message|mail(?:ing)?', 'customers?|clients?|users|subscribers?|investors?|partners?|followers?|players?|everyone|newsletter|audience')],
};
const ALLOWED = {
  release: [word('deploy\\w*|releas(?:e|ed|ing)|publish\\w*|push\\w*|merg(?:e|ed|ing)|roll[- ]?out|ship(?:ping)?|roll(?:ing)?[- ]?back|rollback')],
  restart: [word('restart\\w*|reboot\\w*')],
  read: [near('read\\w*|inspect\\w*|analy[sz]\\w*|check\\w*|query|querying|look (?:at|into)', '(?:a )?copy of (?:the )?(?:prod(?:uction)? )?(?:database|db|data)|(?:database|db) (?:copy|snapshot|replica)|read[- ]only|logs?')],
  economy: [near('econom\\w*|balanc\\w*|prices?|rewards?|drop rates?|payback', 'dry[- ]?run|rollback|revert\\w*|trial run')],
};
export const RISK_CLASSES = Object.freeze(Object.keys(ALLOWED));

function patterns(key, english) {
  const out = [...english];
  for (const lang of LOCALES) {
    if (lang === 'en') continue;
    const value = data(`risk.${key}`, null, { ORBIT_LANG: lang });
    out.push(...(Array.isArray(value) ? value : value instanceof RegExp ? [value] : []));
  }
  return out;
}
// A hit counts unless it is negated in its own clause ("do not delete the database").
function hit(body, list) {
  return list.some(pattern => {
    for (const m of body.matchAll(new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : pattern.flags + 'g'))) {
      if (!negatedAt(body, m.index)) return true;
    }
    return false;
  });
}

export function classifyRisk({ text = '', summary = '', kind = null } = {}) {
  // A post speaks for the owner in public: always his own decision. A review records a verdict on local branches.
  if (kind === 'post') return { blocked: 'publication', classes: [] };
  if (kind === 'review_batch') return { blocked: null, classes: ['review'] };
  const body = flat(`${summary}\n${text}`).toLowerCase().replace(/\u0451/g, '\u0435');
  const blocked = Object.entries(FORBIDDEN).find(([key, list]) => hit(body, patterns(key, list)))?.[0] || null;
  // The summary the owner sees names the operation; the brief may add more.
  let classes = Object.entries(ALLOWED).filter(([key, list]) => hit(body, patterns(key, list))).map(([key]) => key);
  // "with a way back" of an economy edit is its safety net, not a release.
  if (classes.includes('economy')) {
    const rest = patterns('wayBack', [/roll(?:ing)?[- ]?back\w*/giu]).reduce((left, pattern) => left.replace(pattern, ' '), body);
    if (!hit(rest, patterns('release', ALLOWED.release))) classes = classes.filter(x => x !== 'release');
  }
  return { blocked: blocked || (classes.length ? null : 'unclear'), classes };
}
