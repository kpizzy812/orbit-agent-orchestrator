import { data } from '../i18n.mjs';
import { needsApproval } from './approval-filter.mjs';

// What ORBIT never does on its own: deploy/publish (approval-filter), money, destructive deletion, credentials,
// and messages to other people. The guard routes such backlog items to the owner instead of a background run.
// It is a router, not a sandbox: background routes still have no push/deploy rights and executors keep their sandbox.
// Patterns are bound to an object noun so that ordinary dev work ("fix the delete button",
// "add payment form validation tests") stays runnable. Locale catalogs add their own words under orchestra.guard*
// (extra patterns tested in addition to the English ones).
const MONEY = /\b(?:(?:make|send|initiate|process|issue|execute)\s+(?:a\s+|the\s+)?(?:payments?|transfers?|refunds?|payouts?|wire)|pay\s+(?:the|an?|our|for|invoice|bill|salary|contractor)|transfer\s+(?:the\s+)?(?:funds|money|\$|\d|usd|eur|usdt|usdc|btc|eth|tokens?|balance)|withdraw\s+(?:the\s+)?(?:funds|money|\$|\d|balance|from)|(?:purchase|buy|order|rent)\s+(?:an?\s+|the\s+|some\s+|more\s+|new\s+)?(?:subscriptions?|licen[cs]es?|domains?|servers?|credits?|plans?|tokens?|ads?|traffic|hosting|vps|gpus?|seats?)|top[- ]?up\s+(?:the\s+)?(?:balance|account|wallet)|place\s+(?:an?\s+)?(?:order|trade|bet))\b/iu;
const DELETION = /\b(?:delete|drop|remove|wipe|purge|truncate|erase|destroy)\s+(?:(?:the|all|old|our|every|production|prod|user|remote|live|stale)\s+)*(?:data(?:bases?)?|db|tables?|branch(?:es)?|repo(?:s|sitor(?:y|ies))?|buckets?|users?|accounts?|backups?|volumes?|records|collections?|tags?|releases?|servers?|instances?|containers?|dns|domains?|channels?|messages|posts)\b|\brm\s+-(?:[a-z]*r[a-z]*f|[a-z]*f[a-z]*r)\b|\breset\s+--hard\b|\bpush\s+(?:-f\b|--force)|\bclean\s+-[a-z]*f/iu;
const CREDENTIALS = /\b(?:rotate|revoke|regenerate|reset|change|create|issue|share|export)\s+(?:(?:the|all|our|new|an?|production|prod)\s+)*(?:api[- ]?keys?|(?:api|access|auth|bot|github|npm|refresh|deploy)[- ]tokens?|passwords?|credentials?|secrets?|ssh[- ]keys?|certificates?|private[- ]keys?|seed[- ]phrases?)\b/iu;
const OUTREACH = /\b(?:send|email|e-mail|dm|message|text|tweet|post|reply|invite|notify)\s+(?:(?:an?|the|our|all)\s+)?(?:(?:emails?|messages?|dms?|newsletters?|invites?|invitations?|announcements?|notifications?)\s+)?(?:to\s+)?(?:(?:the|our|all)\s+)?(?:customers?|clients?|users?|subscribers?|investors?|partners?|leads?|followers?|everyone|people|community|audience|players?)\b/iu;
const NEGATION = /(?<![\p{L}\p{N}'])(?:do not|don't|dont|never|not|no need to|no|without|can't|cannot|won't|whether|can we|should we|may we|is it (?:safe|ok|okay) to|check if)(?![\p{L}\p{N}'])/giu;
const SENTENCE = /[.!?;\n…]/u;
const NEVER = /(?!)/u;

export const GUARD_CATEGORIES = Object.freeze(['deploy', 'money', 'deletion', 'credentials', 'outreach']);

const flat = text => String(text ?? '').normalize('NFKC').replace(/\p{Cf}/gu, '').replace(/[‘’]/gu, "'");
// A hit counts unless a negator appears shortly before it in the same sentence ("do not delete the database").
function hit(text, pattern) {
  const re = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : pattern.flags + 'g');
  for (const m of text.matchAll(re)) {
    const before = text.slice(0, m.index).split(SENTENCE).pop();
    const words = before.trim().split(/\s+/u).slice(-4).join(' ');
    const negation = new RegExp(data('orchestra.sensitiveNegation', NEGATION).source, 'giu');
    if (!negation.test(words)) return true;
  }
  return false;
}

// Returns the first category that needs the owner, or null when the text is ordinary local work.
export function guardCategory(text) {
  const body = flat(text);
  if (!body.trim()) return null;
  const rules = [['money', MONEY], ['deletion', DELETION], ['credentials', CREDENTIALS], ['outreach', OUTREACH]];
  for (const [category, english] of rules) {
    const key = `orchestra.guard${category[0].toUpperCase()}${category.slice(1)}`;
    if (hit(body, english) || hit(body, data(key, NEVER))) return category;
  }
  return needsApproval(body) ? 'deploy' : null;
}
